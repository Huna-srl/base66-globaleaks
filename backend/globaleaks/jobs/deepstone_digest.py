"""GlobaLeaks 5.0.101 notification overlay. Only the native Mail/User queue is used.

No report content, identifiers, SMTP credentials or recipient lists are written to logs.
The original application image is retained; the overlay must match its audited sources.
"""
from datetime import datetime, time, timedelta, timezone
from email.message import EmailMessage
from email.utils import formatdate, make_msgid
import json
from pathlib import Path
import smtplib
import ssl
from zoneinfo import ZoneInfo

CASE = 'DS-DIGEST-V1:pending'
CLAIM = 'DS-DIGEST-V1:claim:'
SENT = 'DS-DIGEST-V1:sent:'
NATIVE = 'DS-NATIVE-V1:'
SUBJECT = 'Notifica di servizio'
BODY = 'Accedi alla piattaforma per consultare gli aggiornamenti disponibili.'
SENDER = 'app@base66studio.it'
SMTP_PROFILE_SOURCE = 'root'
ROME = ZoneInfo('Europe/Rome')
CASE_TYPES = frozenset({'tip', 'tip_update', 'tip_access', 'tip_reminder',
    'tip_expiration_summary', 'unread_tips', 'identity_provided',
    'identity_access_request', 'identity_access_authorized', 'identity_access_denied'})
NATIVE_TYPES = frozenset({'pgp_alert', 'admin_pgp_alert', 'admin_anomaly', 'admin_test',
    'https_certificate_expiration', 'https_certificate_renewal_failure',
    'software_update_available', 'admin_signup_alert', 'signup', 'activation',
    'email_validation', 'account_activation', 'password_reset_validation', 'user_credentials'})
HEALTH = Path('/var/globaleaks/.deepstone-digest-health')


def window(now):
    """The local window is 17:00–17:15; UTC cutoff matches native naive UTC dates."""
    if now.tzinfo is None:
        raise ValueError('aware clock required')
    local = now.astimezone(ROME)
    start = datetime.combine(local.date(), time(17), ROME)
    if not start <= local < start + timedelta(minutes=15):
        return None
    return local.date().isoformat(), start.astimezone(timezone.utc).replace(tzinfo=None)


def last_closed_cutoff(now):
    local = now.astimezone(ROME)
    start = datetime.combine(local.date(), time(17), ROME)
    if local < start + timedelta(minutes=15):
        start = datetime.combine(local.date() - timedelta(days=1), time(17), ROME)
    return start.astimezone(timezone.utc).replace(tzinfo=None)


def message(address):
    m = EmailMessage()
    m['From'] = SENDER
    m['To'] = address
    m['Subject'] = SUBJECT
    m['Date'] = formatdate(usegmt=True)
    m['Message-ID'] = make_msgid(domain='base66studio.it')
    m['X-SMTPAPI'] = json.dumps({'filters': {x: {'settings': {'enable': 0}} for x in ('opentrack', 'clicktrack')}}, separators=(',', ':'))
    m.set_content(BODY)
    return m


def smtp_notification(state):
    """Use the service-owned SMTP transport without copying tenant credentials."""
    root = state.tenants.get(1)
    return root.cache.notification if root is not None else None


def settings_ready(n):
    return (n is not None and n.smtp_server == 'smtp.sendgrid.net' and n.smtp_port == 587 and
            n.smtp_security == 'TLS' and n.smtp_authentication and n.smtp_username == 'apikey'
            and n.smtp_source_email == SENDER and bool(n.smtp_password))


def deliver(n, address):
    """No provider connection at all unless called by the local window scheduler."""
    if not settings_ready(n):
        return False
    try:
        with smtplib.SMTP('smtp.sendgrid.net', 587, timeout=20) as client:
            client.ehlo()
            client.starttls(context=ssl.create_default_context())
            client.ehlo()
            client.login('apikey', n.smtp_password)
            return not client.send_message(message(address), from_addr=SENDER, to_addrs=[address])
    except (OSError, smtplib.SMTPException, ValueError):
        return False


def set_health(ok):
    # A boolean only; no event timestamps, counts, addresses, tokens or exceptions.
    try:
        value = 'ok\n' if ok else 'error\n'
        if HEALTH.exists() and HEALTH.read_text() == value:
            return
        tmp = HEALTH.with_name(HEALTH.name + '.tmp')
        tmp.write_text(value)
        tmp.chmod(0o600)
        tmp.replace(HEALTH)
    except OSError:
        pass


def patch_spool(job_class):
    """Install the replacement spool after upstream Notification's class definition."""
    from globaleaks import models
    from globaleaks.orm import transact
    from twisted.internet import defer
    from twisted.internet.threads import deferToThread
    from sqlalchemy import func, or_
    from globaleaks.utils.utility import deferred_sleep

    M, U = models.Mail, models.User

    def has_prefix(prefix):
        # The upstream ORM's SQLite authorizer permits substr but denies LIKE.
        return func.substr(M.subject, 1, len(prefix)) == prefix

    @transact
    def native_mails(session):
        return [(m.id, m.tid, m.address, m.subject, m.body)
                for m in session.query(M).filter(has_prefix(NATIVE))
                .order_by(M.creation_date).limit(5)]

    @transact
    def finish_native(session, identifier):
        session.query(M).filter(M.id == identifier).delete(synchronize_session=False)

    @transact
    def queue_healthy(session):
        # Legacy/unclassified messages never leave the instance. Review separately.
        return not session.query(M.id).filter(~or_(has_prefix(NATIVE), M.subject == CASE,
            has_prefix(CLAIM), has_prefix(SENT))).first()

    @transact
    def claim(session, day, cutoff):
        # Keep a minimal sent marker until tomorrow to enforce one attempt per tenant/address/day.
        session.query(M).filter(has_prefix(SENT), M.subject != SENT + day).delete(synchronize_session=False)
        due = session.query(M).filter(M.creation_date < cutoff,
            or_(M.subject == CASE, has_prefix(CLAIM)), M.subject != CLAIM + day).all()
        groups = {}
        for row in due:
            groups.setdefault((row.tid, row.address), []).append(row)
        out = []
        for (tid, address), rows in groups.items():
            # Never send to a revoked, disabled, changed or non-recipient address.
            authorized = session.query(U.id).filter(U.tid == tid, U.mail_address == address,
                U.enabled.is_(True), U.notification.is_(True), U.role.in_(['receiver', 'custodian', 'analyst'])).first()
            if not authorized or not address or '\n' in address or '\r' in address:
                for row in rows:
                    session.delete(row)
                continue
            if session.query(M.id).filter(M.tid == tid, M.address == address,
                    M.subject.in_([CLAIM + day, SENT + day])).first():
                continue
            for row in rows:
                row.subject = CLAIM + day
                row.body = ''
            out.append((tid, address))
        return out

    @transact
    def still_authorized(session, tid, address):
        return bool(session.query(U.id).filter(U.tid == tid, U.mail_address == address,
            U.enabled.is_(True), U.notification.is_(True), U.role.in_(['receiver', 'custodian', 'analyst'])).first())

    @transact
    def finish_digest(session, day, tid, address, sent):
        rows = session.query(M).filter(M.tid == tid, M.address == address, M.subject == CLAIM + day).all()
        if sent and rows:
            rows[0].subject = SENT + day
            rows[0].body = ''
            for row in rows[1:]:
                session.delete(row)
        # Ambiguous failures are held until tomorrow, not retried on the same day.

    @transact
    def failed_claims(session, closed_cutoff):
        return bool(session.query(M.id).filter(or_(has_prefix(CLAIM),
            (M.subject == CASE) & (M.creation_date < closed_cutoff))).first())

    @defer.inlineCallbacks
    def spool(self):
        # Process the daily window before routine native mail so a backlog cannot
        # push the digest past 17:15. No send if notifications are disabled.
        now = window(datetime.now(timezone.utc))
        healthy = yield queue_healthy()
        if now is not None and not self.state.settings.disable_notifications:
            day, cutoff = now
            for tid, address in (yield claim(day, cutoff)):
                sent = False
                if window(datetime.now(timezone.utc)) == now and tid in self.state.tenants and (yield still_authorized(tid, address)):
                    cache = self.state.tenants[tid].cache
                    if cache.mode == 'default' and not self.state.settings.disable_notifications:
                        sent = yield deferToThread(deliver, smtp_notification(self.state), address)
                yield finish_digest(day, tid, address, sent)
        # Account/operational mail remains immediate with original native TLS path.
        for identifier, tid, address, subject, body in (yield native_mails()):
            if (yield self.state.sendmail(tid, address, subject, body)):
                yield finish_native(identifier)
            yield deferred_sleep(1)
        failed = yield failed_claims(last_closed_cutoff(datetime.now(timezone.utc)))
        set_health(healthy and not failed)

    job_class.spool_emails = spool

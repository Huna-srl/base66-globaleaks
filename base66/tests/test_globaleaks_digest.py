from datetime import datetime, timezone
from email import policy
from email.parser import BytesParser
import json
import textwrap
import sqlite3
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import patch, MagicMock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import globaleaks_digest as digest
import globaleaks_digest_overlay as overlay


class DigestTests(unittest.TestCase):
    def test_timezone_dst_cutoff(self):
        for d, hour in ((datetime(2026, 12, 21, tzinfo=timezone.utc), 16),
                        (datetime(2027, 7, 1, tzinfo=timezone.utc), 15)):
            self.assertIsNone(digest.window(d.replace(hour=hour-1, minute=59)))
            self.assertEqual(digest.window(d.replace(hour=hour)), (d.date().isoformat(), d.replace(hour=hour, tzinfo=None)))
            self.assertIsNotNone(digest.window(d.replace(hour=hour, minute=14)))
            self.assertIsNone(digest.window(d.replace(hour=hour, minute=15)))

    def test_email_metadata_minimal(self):
        m = BytesParser(policy=policy.default).parsebytes(digest.message('receiver@example.org').as_bytes())
        self.assertEqual(m['From'], 'app@base66studio.it')
        self.assertEqual(m['To'], 'receiver@example.org')
        self.assertEqual(m['Subject'], digest.SUBJECT)
        self.assertEqual(m.get_content().strip(), digest.BODY)
        self.assertFalse(m.is_multipart())
        self.assertEqual(json.loads(m['X-SMTPAPI'])['filters'], {'opentrack': {'settings': {'enable': 0}}, 'clicktrack': {'settings': {'enable': 0}}})

    def test_smtp_only_approved_tls_and_sender(self):
        n = types.SimpleNamespace(smtp_server='smtp.sendgrid.net', smtp_port=587, smtp_security='TLS',
            smtp_authentication=True, smtp_username='apikey', smtp_password='FAKE_TEST_KEY', smtp_source_email=digest.SENDER)
        with patch.object(digest.smtplib, 'SMTP') as smtp:
            smtp.return_value.__enter__.return_value.send_message.return_value = {}
            for k, v in [('smtp_server','mail.globaleaks.org'), ('smtp_port',25), ('smtp_security','PLAIN'), ('smtp_source_email','other@example.org')]:
                bad = types.SimpleNamespace(**dict(vars(n), **{k:v}))
                self.assertFalse(digest.deliver(bad, 'r@example.org'))
            smtp.assert_not_called()
            self.assertTrue(digest.deliver(n, 'r@example.org'))
            c = smtp.return_value.__enter__.return_value
            self.assertEqual([x[0] for x in c.method_calls], ['ehlo','starttls','ehlo','login','send_message'])
            self.assertEqual(c.send_message.call_args.kwargs['to_addrs'], ['r@example.org'])

    def test_native_transport_uses_root_and_keeps_origin(self):
        # Exercise the actual overlay generator against a minimal fixture with
        # the same upstream source anchors, without loading the GL runtime.
        fixture = {
            'rest/api.py': b'def missing():\n    if True:\n        if True:\n            e = errors.ResourceNotFound\n',
            'jobs/notification.py': b'class Notification: pass\n',
            'utils/templating.py': b'class Renderer:\n    def get_mail_subject_and_body(self, data):\n        return subject, body\n',
            'utils/mail.py': b"""def mail():\n    multipart['X-Mailer'] = "fnord"\n""",
            'state.py': textwrap.dedent("""\
                class State:
                    def sendmail(self, tid, to_address, subject, body):
                        if self.settings.disable_notifications:
                            return succeed(True)
                        if self.tenants[tid].cache.mode != 'default':
                            tid = 1
                        return sendmail(tid,
                                        self.tenants[tid].cache.notification.smtp_server,
                                        self.tenants[tid].cache.notification.smtp_port,
                                        self.tenants[tid].cache.notification.smtp_security,
                                        self.tenants[tid].cache.notification.smtp_authentication,
                                        self.tenants[tid].cache.notification.smtp_username,
                                        self.tenants[tid].cache.notification.smtp_password,
                                        self.tenants[tid].cache.name,
                                        self.tenants[tid].cache.notification.smtp_source_email,
                                        to_address,
                                        self.tenants[tid].cache.name + ' - ' + subject,
                                        body,
                                        self.tenants[1].cache.anonymize_outgoing_connections,
                                        self.settings.socks_socket)
                """).encode(),
        }
        with patch.object(overlay, 'FILES', {k:overlay.blob_sha(v) for k,v in fixture.items()}):
            generated = overlay.patch_sources(fixture, '')
        transport = MagicMock(return_value=True)
        scope = {'succeed': lambda x:x, 'sendmail':transport}
        exec(generated['state.py'], scope)
        state = scope['State']()
        n = types.SimpleNamespace(smtp_server='smtp.sendgrid.net', smtp_port=587,
            smtp_security='TLS', smtp_authentication=True, smtp_username='apikey',
            smtp_password='FAKE_ROOT_TEST_KEY', smtp_source_email=digest.SENDER)
        def site(name, notification, mode='default'):
            return types.SimpleNamespace(cache=types.SimpleNamespace(name=name,
                notification=notification, mode=mode, anonymize_outgoing_connections=False))
        state.tenants = {1:site('Base66', n), 2:site('IAM', None), 3:site('Ligeam', None)}
        state.settings = types.SimpleNamespace(disable_notifications=False, socks_socket=None)
        with patch.dict(sys.modules, {'globaleaks.jobs.deepstone_digest':digest}):
            for tid, name in ((2,'IAM'),(3,'Ligeam')):
                addr = f'{tid}@example.org'
                self.assertTrue(state.sendmail(tid, addr, digest.NATIVE+'Activation', 'synthetic'))
                transport.assert_called_with(tid, 'smtp.sendgrid.net', 587, 'TLS',
                    True, 'apikey', 'FAKE_ROOT_TEST_KEY', name, digest.SENDER,
                    addr, name+' - Activation', 'synthetic', False, None)
            transport.reset_mock()
            self.assertFalse(state.sendmail(2, 'a@example.org', 'unclassified', 'test'))
            n.smtp_password = ''
            self.assertFalse(state.sendmail(2, 'a@example.org', digest.NATIVE+'Activation', 'test'))
            transport.assert_not_called()
        self.assertIs(digest.smtp_notification(state), n)
        self.assertIsNone(digest.smtp_notification(types.SimpleNamespace(tenants={})))

    def test_exact_upstream_guard(self):
        with self.assertRaises(ValueError):
            overlay.patch_sources({k:b'changed' for k in overlay.FILES}, '')
        self.assertEqual(len(overlay.mounts(Path('/srv/app/deploy/apps/globaleaks'))), 6)
        self.assertIn('/srv/app/digest-overlay/api.py:' + overlay.PACKAGE + '/rest/api.py:ro',
                      overlay.mounts(Path('/srv/app')))
        self.assertTrue(all(m.endswith(':ro') for m in overlay.mounts(Path('/srv/app'))))

try:
    import sqlalchemy as sa
    from sqlalchemy.orm import declarative_base, sessionmaker
    from twisted.internet import defer
    from twisted.internet import threads
    HAS_DEPS = True
except ImportError:
    HAS_DEPS = False


@unittest.skipUnless(HAS_DEPS, 'optional SQLAlchemy/Twisted integration dependencies unavailable')
class DigestSpoolTests(unittest.TestCase):
    def setUp(self):
        base = declarative_base()
        class Mail(base):
            __tablename__ = 'mail'
            id = sa.Column(sa.Integer, primary_key=True)
            tid = sa.Column(sa.Integer)
            address = sa.Column(sa.String)
            subject = sa.Column(sa.String)
            body = sa.Column(sa.String)
            creation_date = sa.Column(sa.DateTime)
        class User(base):
            __tablename__ = 'user'
            id = sa.Column(sa.Integer, primary_key=True)
            tid = sa.Column(sa.Integer)
            mail_address = sa.Column(sa.String)
            enabled = sa.Column(sa.Boolean)
            notification = sa.Column(sa.Boolean)
            role = sa.Column(sa.String)
        engine = sa.create_engine('sqlite://')
        base.metadata.create_all(engine)
        # Reproduce GlobaLeaks v5.0.101 ORM's SQLite authorizer.
        @sa.event.listens_for(engine, 'checkout')
        def lockdown(conn, record, proxy):
            def authorize(action, table, column, location, ignore):
                allowed = action in (sqlite3.SQLITE_DELETE, sqlite3.SQLITE_INSERT,
                    sqlite3.SQLITE_READ, sqlite3.SQLITE_SELECT, sqlite3.SQLITE_TRANSACTION,
                    sqlite3.SQLITE_UPDATE) or (action == sqlite3.SQLITE_FUNCTION and
                    column in ('count', 'length', 'lower', 'min', 'max', 'substr'))
                return sqlite3.SQLITE_OK if allowed else sqlite3.SQLITE_DENY
            conn.set_authorizer(authorize)
        self.Session = sessionmaker(bind=engine)
        self.Mail, self.User = Mail, User
        def transact(fn):
            def run(*args):
                with self.Session.begin() as s:
                    return defer.succeed(fn(s, *args))
            return run
        modules = {'globaleaks': types.SimpleNamespace(models=types.SimpleNamespace(Mail=Mail, User=User)),
            'globaleaks.orm': types.SimpleNamespace(transact=transact),
            'globaleaks.utils.utility': types.SimpleNamespace(deferred_sleep=lambda x: defer.succeed(None))}
        class Job: pass
        with patch.dict(sys.modules, modules), patch.object(threads, 'deferToThread', lambda f,*a: defer.succeed(f(*a))):
            digest.patch_spool(Job)
        self.job = Job()
        self.job.state = types.SimpleNamespace(tenants={1:types.SimpleNamespace(cache=types.SimpleNamespace(mode='default',notification='root')),2:types.SimpleNamespace(cache=types.SimpleNamespace(mode='default',notification='tenant2')),
            3:types.SimpleNamespace(cache=types.SimpleNamespace(mode='default',notification='tenant3'))},
            settings=types.SimpleNamespace(disable_notifications=False), sendmail=MagicMock(side_effect=lambda *a:defer.succeed(True)))
        self.day = datetime(2026,12,21,16,0,tzinfo=timezone.utc)
        self.old = self.day.replace(tzinfo=None, hour=12)
        with self.Session.begin() as s:
            for tid,address,enabled in [(2,'a@example.org',True),(3,'b@example.org',True),(2,'revoked@example.org',False)]:
                s.add(User(tid=tid,mail_address=address,enabled=enabled,notification=True,role='receiver'))
        self.health = MagicMock()

    def add(self, tid, address, subject=digest.CASE, date=None):
        with self.Session.begin() as s:
            s.add(self.Mail(tid=tid,address=address,subject=subject,body='SYNTHETIC',creation_date=date or self.old))

    def spool(self, when, success=True):
        class Clock(datetime):
            @classmethod
            def now(cls, tz=None): return when
        with patch.object(digest,'datetime',Clock), patch.object(digest,'set_health',self.health), patch.object(digest,'deliver',return_value=success) as delivery:
            d = self.job.spool_emails()
            self.assertTrue(d.called)
            errors=[]
            d.addErrback(lambda f: errors.append(f))
            self.assertFalse(errors, errors)
            return [x.args for x in delivery.call_args_list]

    def test_conditions_dedup_revocation_and_native(self):
        for _ in range(5): self.add(2,'a@example.org')
        self.add(3,'b@example.org'); self.add(2,'revoked@example.org')
        self.add(2,'a@example.org',digest.NATIVE+'Account')
        self.add(2,'a@example.org','Legacy secret subject')
        self.add(2,'a@example.org',date=self.day.replace(tzinfo=None,minute=1))
        self.assertEqual(self.spool(self.day.replace(hour=15)),[])
        self.job.state.sendmail.assert_called_once_with(2,'a@example.org',digest.NATIVE+'Account','SYNTHETIC')
        self.assertCountEqual(self.spool(self.day), [('root','a@example.org'),('root','b@example.org')])
        self.assertEqual(self.spool(self.day.replace(minute=10)),[])
        self.assertEqual(self.spool(self.day.replace(day=22)), [('root','a@example.org')])
        self.assertFalse(self.health.call_args.args[0]) # legacy queue held, never retransmitted

    def test_shared_transport_keeps_tenant_authorization_and_dedup(self):
        # The same address can be used in two tenants. A disabled account
        # in one tenant must not be made eligible by another tenant's user.
        with self.Session.begin() as s:
            s.add(self.User(tid=3, mail_address='a@example.org', enabled=False,
                            notification=True, role='receiver'))
        self.add(2, 'a@example.org')
        self.add(2, 'a@example.org')
        self.add(3, 'a@example.org')
        self.assertEqual(self.spool(self.day), [('root','a@example.org')])
        self.assertEqual(self.spool(self.day.replace(minute=10)), [])
        with self.Session.begin() as s:
            s.query(self.User).filter_by(tid=3, mail_address='a@example.org').update({'enabled':True})
        self.add(3, 'a@example.org')
        self.add(2, 'a@example.org')
        self.assertCountEqual(self.spool(self.day.replace(day=22)),
                              [('root','a@example.org'), ('root','a@example.org')])

    def test_missed_window_is_not_silent(self):
        self.add(2,'a@example.org')
        self.assertEqual(self.spool(self.day.replace(minute=16)),[])
        self.assertFalse(self.health.call_args.args[0])
        self.assertEqual(self.spool(self.day.replace(day=22)),[('root','a@example.org')])
        self.assertTrue(self.health.call_args.args[0])

    def test_ambiguous_failure_not_retried_until_next_day(self):
        self.add(2,'a@example.org')
        self.assertEqual(self.spool(self.day,False),[('root','a@example.org')])
        self.assertEqual(self.spool(self.day.replace(minute=10)),[])
        self.assertEqual(self.spool(self.day.replace(day=22)),[('root','a@example.org')])
        self.assertTrue(self.health.call_args.args[0])

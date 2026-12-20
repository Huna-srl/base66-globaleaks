from datetime import timedelta
from unittest.mock import patch
from twisted.internet.defer import inlineCallbacks

from globaleaks import models
from globaleaks.jobs import deepstone_digest as digest
from globaleaks.jobs.delivery import Delivery
from globaleaks.jobs.notification import Notification
from globaleaks.models.config import db_set_config_variable
from globaleaks.orm import transact, tw
from globaleaks.tests import helpers
from globaleaks.utils.utility import datetime_never, datetime_now, datetime_null

@transact
def simulate_unread_tips(session):
    # Simulate that 8 days has passed recipients have not accessed reports
    for user in session.query(models.User):
        user.reminder_date = datetime_null()

    for rtip in session.query(models.ReceiverTip):
        rtip.last_access = datetime_null()

    for itip in session.query(models.InternalTip):
        itip.update_date = datetime_now() - timedelta(8)


@transact
def enable_reminders(session):
    for itip in session.query(models.InternalTip):
        itip.reminder_date = datetime_now() - timedelta(1)

@transact
def disable_reminders(session):
    for itip in session.query(models.InternalTip):
        itip.reminder_date = datetime_never()


@transact
def assert_case_batch(session, expected, clear=False):
    rows = session.query(models.Mail).all()
    assert len(rows) == expected
    assert all(row.subject == digest.CASE and row.body == '' for row in rows)
    # This is explicit cleanup of synthetic fixtures between independent
    # reminder-generation checks, not a production queue operation.
    if clear:
        for row in rows:
            session.delete(row)


@transact
def prepare_due_batch(session, cutoff):
    rows = session.query(models.Mail).all()
    assert len(rows) == 4
    for row in rows:
        assert row.subject == digest.CASE and row.body == ''
        row.creation_date = cutoff - timedelta(seconds=1)
    groups = {(row.tid, row.address) for row in rows}
    assert groups
    return groups


@transact
def assert_sent_batch(session, day, groups):
    rows = session.query(models.Mail).all()
    assert len(rows) == len(groups)
    assert {(row.tid, row.address) for row in rows} == groups
    assert all(row.subject == digest.SENT + day and row.body == '' for row in rows)


class TestNotification(helpers.TestGLWithPopulatedDB):
    @inlineCallbacks
    def check_disabled_spool(self, notification, expected):
        self.assertTrue(self.state.settings.disable_notifications)
        # Tests initialize with notifications disabled. The Base66 spool must
        # retain case events rather than silently treating them as sent.
        with patch.object(digest, 'deliver') as deliver, patch.object(digest, 'set_health'):
            yield notification.spool_emails()
            deliver.assert_not_called()
        yield assert_case_batch(expected, True)
        yield self.test_model_count(models.Mail, 0)

    @inlineCallbacks
    def test_notification(self):
        yield self.test_model_count(models.User, 9)

        yield self.test_model_count(models.InternalTip, 0)
        yield self.test_model_count(models.ReceiverTip, 0)
        yield self.test_model_count(models.InternalFile, 0)
        yield self.test_model_count(models.ReceiverFile, 0)
        yield self.test_model_count(models.Comment, 0)
        yield self.test_model_count(models.Mail, 0)

        yield self.perform_full_submission_actions()

        yield self.test_model_count(models.InternalTip, 2)
        yield self.test_model_count(models.ReceiverTip, 4)
        yield self.test_model_count(models.InternalFile, 4)
        yield self.test_model_count(models.WhistleblowerFile, 0)
        yield self.test_model_count(models.ReceiverFile, 0)
        yield self.test_model_count(models.Comment, 4)
        yield self.test_model_count(models.Mail, 0)

        yield Delivery().run()

        yield self.test_model_count(models.InternalTip, 2)
        yield self.test_model_count(models.ReceiverTip, 4)
        yield self.test_model_count(models.InternalFile, 4)
        yield self.test_model_count(models.WhistleblowerFile, 8)
        yield self.test_model_count(models.ReceiverFile, 0)
        yield self.test_model_count(models.Comment, 4)
        yield self.test_model_count(models.Mail, 0)

        notification = Notification()
        notification.skip_sleep = True

        yield notification.generate_emails()

        yield self.test_model_count(models.Mail, 4)

        yield self.check_disabled_spool(notification, 4)

        yield simulate_unread_tips()

        # Disable the unread reminder and ensure no unread reminders are sent
        tw(db_set_config_variable, 1, 'timestamp_daily_notifications', 0)
        save_var = self.state.tenants[1].cache.unread_reminder_time
        self.state.tenants[1].cache.unread_reminder_time = 0
        yield notification.generate_emails()
        yield self.test_model_count(models.Mail, 0)

        # Re-enable the unread reminder and ensure unread reminders are sent
        tw(db_set_config_variable, 1, 'timestamp_daily_notifications', 0)
        self.state.tenants[1].cache.unread_reminder_time = save_var
        yield notification.generate_emails()
        yield self.test_model_count(models.Mail, 2)

        yield self.check_disabled_spool(notification, 2)

        tw(db_set_config_variable, 1, 'timestamp_daily_notifications', 0)
        yield enable_reminders()
        yield notification.generate_emails()
        yield self.test_model_count(models.Mail, 2)
        yield self.check_disabled_spool(notification, 2)
        yield disable_reminders()

        tw(db_set_config_variable, 1, 'timestamp_daily_notifications', 0)
        yield notification.generate_emails()
        yield self.test_model_count(models.Mail, 0)

        yield self.set_itips_expiration_as_near_to_expire()

        # Disable the expiration reminders and ensure expiration reminders are not sent
        tw(db_set_config_variable, 1, 'timestamp_daily_notifications', 0)
        save_var = self.state.tenants[1].cache.notification.tip_expiration_threshold
        self.state.tenants[1].cache.notification.tip_expiration_threshold = 0
        yield notification.generate_emails()
        yield self.test_model_count(models.Mail, 0)

        # Re-enable the expiration reminders and ensure expiration reminders are sent
        tw(db_set_config_variable, 1, 'timestamp_daily_notifications', 0)
        self.state.tenants[1].cache.notification.tip_expiration_threshold = save_var
        yield notification.generate_emails()
        yield self.test_model_count(models.Mail, 2)

        yield self.check_disabled_spool(notification, 2)

    @inlineCallbacks
    def test_digest_window_deduplicates_and_retains_sent_marker(self):
        yield self.perform_full_submission_actions()
        yield Delivery().run()
        notification = Notification()
        notification.skip_sleep = True
        yield notification.generate_emails()
        cutoff = datetime_now() + timedelta(days=1)
        day = cutoff.date().isoformat()
        groups = yield prepare_due_batch(cutoff)
        # No wall-clock change, real SMTP, production data or health writes.
        with patch.object(self.state.settings, 'disable_notifications', False), \
             patch.object(digest, 'window', return_value=None), \
             patch.object(digest, 'set_health'), \
             patch.object(digest, 'deliver', return_value=True) as deliver:
            yield notification.spool_emails()
            deliver.assert_not_called()
            yield assert_case_batch(4)
            with patch.object(digest, 'window', return_value=(day, cutoff)):
                yield notification.spool_emails()
                yield assert_sent_batch(day, groups)
                self.assertEqual(deliver.call_count, len(groups))
                yield notification.spool_emails()
                self.assertEqual(deliver.call_count, len(groups))
                yield assert_sent_batch(day, groups)

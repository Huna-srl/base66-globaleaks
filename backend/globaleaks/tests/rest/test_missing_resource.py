import json
from unittest import TestCase
from unittest.mock import Mock

from sqlalchemy.orm.exc import NoResultFound
from twisted.python.failure import Failure

from globaleaks.rest import api, errors


class TestMissingResource(TestCase):
    def respond(self, error, finished=False):
        request = Mock(finished=finished)
        api.APIResourceWrapper.handle_exception(None, error, request)
        return request

    def test_missing_resource_is_generic_json_404(self):
        for error in (NoResultFound('private'), Failure(NoResultFound('private')),
                      errors.ResourceNotFound, errors.ResourceNotFound()):
            with self.subTest(error=type(error).__name__):
                request = self.respond(error)
                request.setResponseCode.assert_called_once_with(404)
                request.setHeader.assert_called_once_with(b'content-type', b'application/json')
                request.write.assert_called_once()
                self.assertEqual(json.loads(request.write.call_args[0][0]), {
                    'error_code': 6,
                    'error_message': errors.ResourceNotFound.reason,
                    'arguments': [],
                })

    def test_preserves_other_errors(self):
        self.respond(errors.ForbiddenOperation()).setResponseCode.assert_called_once_with(403)

    def test_finished_request_is_untouched(self):
        request = self.respond(NoResultFound(), finished=True)
        self.assertEqual(request.method_calls, [])

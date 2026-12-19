"""Build read-only source overlays from exactly the audited installed upstream files."""
import base64
import hashlib
import json
from pathlib import Path
import re
import os
import tempfile

FILES = {
    'rest/api.py': '59ba967ba51225a7f7a97fbb70ecc9ce2d697656',
    'jobs/notification.py': 'b45926fc9392cf079424a948ac9b0143bcfb0fef',
    'utils/templating.py': '580f4bbb8108d59ee0b5892af3b1705f3117a6f1',
    'state.py': '209c57854a7129aa8936110fa6ca140c026b8f35',
    'utils/mail.py': '4838ed2e3c4d31bb0363c759cd36cc98c3f20b0d',
}
PACKAGE = '/usr/lib/python3/dist-packages/globaleaks'
DEST = {'rest/api.py': 'api.py', 'jobs/notification.py': 'notification.py', 'utils/templating.py': 'templating.py',
        'state.py': 'state.py', 'utils/mail.py': 'mail.py', 'jobs/deepstone_digest.py': 'deepstone_digest.py'}
IMAGE = 'globaleaks/globaleaks@sha256:ac1b314bf78d0b2f862aa60d3b29049a4aaf0124144b87aa632098d0df38164e'


def blob_sha(data):
    return hashlib.sha1(b'blob ' + str(len(data)).encode() + b'\0' + data).hexdigest()


def replace_once(source, old, new):
    if source.count(old) != 1:
        raise ValueError('digest_source_anchor')
    return source.replace(old, new, 1)


def patch_sources(upstream, adapter):
    if set(upstream) != set(FILES) or any(blob_sha(upstream[p]) != sha for p, sha in FILES.items()):
        raise ValueError('digest_upstream_version_mismatch')
    t = upstream['utils/templating.py'].decode()
    t = replace_once(t, '    def get_mail_subject_and_body(self, data):\n', '''    def get_mail_subject_and_body(self, data):
        from globaleaks.jobs.deepstone_digest import CASE_TYPES, NATIVE_TYPES, CASE, NATIVE
        if data['type'] in CASE_TYPES:
            # Never render identifiers, case fields, links, or even the tenant name.
            return CASE, ''
''')
    t = replace_once(t, '        return subject, body\n', '''        if data['type'] in NATIVE_TYPES:
            subject = NATIVE + subject
        return subject, body
''')
    n = upstream['jobs/notification.py'].decode() + '\n\nfrom globaleaks.jobs.deepstone_digest import patch_spool\npatch_spool(Notification)\n'
    s = upstream['state.py'].decode()
    s = replace_once(s, '    def sendmail(self, tid, to_address, subject, body):\n', '''    def sendmail(self, tid, to_address, subject, body):
        from globaleaks.jobs.deepstone_digest import NATIVE, settings_ready, smtp_notification
        if not subject.startswith(NATIVE):
            # No direct unclassified message may reach the provider.
            return succeed(False)
        subject = subject[len(NATIVE):]
''')
    s = replace_once(s, '        return sendmail(tid,\n', '''        notification = smtp_notification(self)
        if not settings_ready(notification):
            return succeed(False)
        return sendmail(tid,
''')
    # Keep the originating tenant's identity and native mail behavior. Only
    # its SMTP transport comes from the root service configuration.
    for field in ('smtp_server', 'smtp_port', 'smtp_security', 'smtp_authentication',
                  'smtp_username', 'smtp_password', 'smtp_source_email'):
        s = replace_once(s, 'self.tenants[tid].cache.notification.' + field, 'notification.' + field)
    m = replace_once(upstream['utils/mail.py'].decode(), "    multipart['X-Mailer'] = \"fnord\"\n", '''    multipart['X-Mailer'] = "fnord"
    if src_mail == 'app@base66studio.it':
        multipart['X-SMTPAPI'] = '{"filters":{"opentrack":{"settings":{"enable":0}},"clicktrack":{"settings":{"enable":0}}}}'
''')
    api = replace_once(upstream['rest/api.py'].decode(),
                       '            e = errors.ResourceNotFound\n',
                       '            e = errors.ResourceNotFound()\n')
    result = {'rest/api.py': api, 'jobs/notification.py': n, 'utils/templating.py': t, 'state.py': s, 'utils/mail.py': m,
              'jobs/deepstone_digest.py': adapter}
    for path, code in result.items():
        compile(code, path, 'exec')
    return result


def mounts(app):
    return [f'{app}/digest-overlay/{name}:{PACKAGE}/{dest}:ro' for dest, name in DEST.items()]


def build(app, image, run):
    if image != IMAGE:
        raise ValueError('digest_image_not_audited')
    # No app data mounted, no network, no capabilities, no package install.
    script = ('import base64,json,pathlib; p=pathlib.Path(' + repr(PACKAGE) + '); '
              'print(json.dumps({x:base64.b64encode((p/x).read_bytes()).decode() for x in ' + repr(list(FILES)) + '}))')
    raw = run('docker', 'run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
              '--security-opt', 'no-new-privileges:true', '--entrypoint', '/usr/bin/python3', image, '-I', '-B', '-c', script)
    files = {path: base64.b64decode(value, validate=True) for path, value in json.loads(raw).items()}
    patched = patch_sources(files, (app / 'globaleaks_digest.py').read_text())
    folder = app / 'digest-overlay'
    folder.mkdir(mode=0o700, exist_ok=True)
    proof = {}
    for dest, source in patched.items():
        data = source.encode()
        name = DEST[dest]
        with tempfile.NamedTemporaryFile(dir=folder, delete=False) as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
            os.fchmod(f.fileno(), 0o444)
        os.replace(f.name, folder / name)
        proof[name] = hashlib.sha256(data).hexdigest()
    return proof


def verify(app, proof):
    return set(proof) == set(DEST.values()) and all(
        hashlib.sha256((app / 'digest-overlay' / name).read_bytes()).hexdigest() == sha and
        not (app / 'digest-overlay' / name).stat().st_mode & 0o222 for name, sha in proof.items())

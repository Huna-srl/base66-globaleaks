# SPDX-License-Identifier: AGPL-3.0-only
# Base66 modifications to upstream GlobaLeaks 5.0.101 (2026-12-19).
# Use the exact audited upstream OCI digest. The six files are the same
# sources mounted read-only by the original deployment.
FROM globaleaks/globaleaks@sha256:ac1b314bf78d0b2f862aa60d3b29049a4aaf0124144b87aa632098d0df38164e
COPY --chmod=0444 backend/globaleaks/jobs/notification.py /usr/lib/python3/dist-packages/globaleaks/jobs/notification.py
COPY --chmod=0444 backend/globaleaks/utils/templating.py /usr/lib/python3/dist-packages/globaleaks/utils/templating.py
COPY --chmod=0444 backend/globaleaks/state.py /usr/lib/python3/dist-packages/globaleaks/state.py
COPY --chmod=0444 backend/globaleaks/utils/mail.py /usr/lib/python3/dist-packages/globaleaks/utils/mail.py
COPY --chmod=0444 backend/globaleaks/jobs/deepstone_digest.py /usr/lib/python3/dist-packages/globaleaks/jobs/deepstone_digest.py
COPY --chmod=0444 backend/globaleaks/rest/api.py /usr/lib/python3/dist-packages/globaleaks/rest/api.py

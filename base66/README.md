# Base66 — GlobaLeaks modified release 5.0.101

**This is not the official GlobaLeaks distribution.** Base66's version is based on upstream release 5.0.101 (28 October 2026), commit `f7706fc6fa5d79c53d84a553d71adb9ce69ca3e8`. Changes recorded 19–20 December 2026. Copyright of the original project and contributors remains unchanged; Base66 changes are available under the same GNU AGPLv3 and its upstream additional terms. See [LICENSE](../LICENSE) and upstream legal notices. No endorsement or affiliation is implied.

## Sorgenti e licenza / Source code and license

Questa versione modificata di GlobaLeaks 5.0.101, rilasciato il 28 ottobre 2026, include il registratore A3+ di Base66 senza trascrizione. La versione modificata è distribuita nel rispetto della GNU AGPLv3 e delle condizioni aggiuntive GlobaLeaks. Il codice sorgente corrispondente è disponibile gratuitamente, senza autenticazione.

- [Scarica il codice sorgente della versione modificata (ZIP)](https://github.com/Huna-srl/base66-globaleaks/archive/1a80b222ec66c505284e453d3e9e2e0c3c043410.zip)
- [Licenza AGPLv3 e condizioni aggiuntive della versione](https://github.com/Huna-srl/base66-globaleaks/blob/1a80b222ec66c505284e453d3e9e2e0c3c043410/LICENSE)
- [GlobaLeaks — progetto originale](https://globaleaks.org/)

- [Istruzioni per compilare e verificare la versione con A3+](https://github.com/Huna-srl/base66-globaleaks/blob/1a80b222ec66c505284e453d3e9e2e0c3c043410/base66/VOICE.md)
- [Archivio della versione precedente con SMTP condiviso e registratore originale](https://github.com/Huna-srl/base66-globaleaks/archive/eca0361f3a3140f48a42b5a54664556a5c8b2cc1.zip)

The archive above pins the complete source and build scripts at `1a80b222ec66c505284e453d3e9e2e0c3c043410`, including the shared SMTP transport and the Base66 A3+ recorder. Use the two-stage [voice build](VOICE.md) for this client. The backend-only recipe below retains the original frontend. The previous deployed release remains available [here](https://github.com/Huna-srl/base66-globaleaks/archive/45abc728f4209f1e28517ebff188b10e47efad8e.zip).

## Source and changes

This branch contains the full upstream source, build and packaging files at the specified version and the modified application source. The notification modification collects eligible notification events into one generic digest per recipient/tenant per local calendar day (17:00–17:15 Europe/Rome), while retaining classified account/operational mail. Events that do not match the allowed categories are held. No report identifiers, contents, attachments, receipt or case URLs are included in digest emails. Recipients and delivery dates remain visible to the SMTP provider.

Modified files (all under `backend/globaleaks/`):
- `rest/api.py`: return the standard generic JSON 404 for a missing database result. The regression test is in `backend/globaleaks/tests/rest/test_missing_resource.py`. Access checks are unchanged.
- `jobs/notification.py`: attach digest spool adapter.
- `utils/templating.py`: classify and suppress case-specific message rendering.
- `state.py`: block unclassified direct mail and use the root site's SMTP transport, preserving tenant identity for ordinary sites.
- `utils/mail.py`: disable SendGrid open/click tracking for service sender.
- `jobs/deepstone_digest.py`: generic digest behavior using the root site's SMTP transport.

`scripts/globaleaks_digest_overlay.py` is the original overlay-generation and verification utility (in this directory); its accompanying adapter matches the new module. The copies are preserved to facilitate reproduction of the deployed read-only overlay. No production SMTP credentials, configuration files, reports, or data are included.

Both native account/operational mail and the daily digest use the SMTP configuration saved on the root site. Child sites keep their independent users, notification preferences, templates, queues and access checks. Child SMTP fields are ignored for delivery; the root credential is neither copied to child settings nor returned by the administration API. A missing or invalid root transport fails closed. Keep root SMTP administration restricted to service administrators.

## Reproduce the code using the original distribution

Use the official build documentation and build scripts at the root of this release for the full program; the application sources already contain the six backend modifications. If using the official audited binary image, a standalone recipe is also provided:

```sh
# From the repository root:
docker build --platform linux/amd64 -f base66/Dockerfile -t base66-globaleaks:5.0.101 .
```

This Dockerfile is an alternative packaging recipe, not a production deployment configuration; the deployment recipe uses the official image pinned by the same SHA-256 digest and mounts those six files read-only. Reproduce the overlay with Python:

```sh
git clone https://github.com/globaleaks/globaleaks-whistleblowing-software.git upstream
git -C upstream checkout --detach f7706fc6fa5d79c53d84a553d71adb9ce69ca3e8
python3 base66/verify_overlay.py upstream
```

Verify the full build and runtime on an isolated test system before use. The digest deliberately requires SendGrid STARTTLS and sender `app@base66studio.it`; other deployments should configure/adapt it and comply with the license if further modified. No API key is needed for tests. Tests use synthetic recipients and mocked delivery.

```sh
python3 -m pip install SQLAlchemy Twisted
python3 -m unittest discover -s base66/tests -p 'test_globaleaks_digest.py' -v
```

## User-facing notice

Keep upstream author/legal notices and the clickable attribution to https://globaleaks.org visible in each UI. Offer the corresponding source without charge or authentication, with a localized modified-version notice identifying the upstream release date/version and linking to a downloadable archive of this branch at the deployed commit. If the additional-terms six-month rule applies, include its prescribed security/update warning. Maintain this notice and archive for each deployed version. See LICENSE §13 and additional terms pursuant to §7(b)/(c). Do not remove the original license or attribution.

This repository contains source code only. It does not host or process whistleblowing submissions.

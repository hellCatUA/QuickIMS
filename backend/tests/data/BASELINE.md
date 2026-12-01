# Test baseline of the v2 base commit

Recorded on 2026-11-30 on commit `25b9ee8` ("Merge the last scanner touches"), before any v2 change.
v2 is judged against this baseline: a test that fails here is not a v2 regression, and every test
that passes here must still pass.

Environment: Linux, Python 3.13.18 (venv with `backend/requirements.txt`, pytest, zxing-cpp),
Node 22.23.5, the frontend `node_modules` of `package-lock.json`.

## Backend

`cd backend && python -m pytest -q -p no:cacheprovider`

- 270 passed, 0 failed, 0 errors, 0 skipped (49 s).
- `test_auth_setup.py::test_sign_in_cycle_over_https` passes.

## Frontend unit scripts

`cd frontend && node scripts/<name>.mjs`, each on its own:

| Script | Result |
|---|---|
| `test-honeywell-integration.mjs` | passed: 191 steps, 0 failures, 0 runtime errors (about 4 minutes) |
| `test-honeywell-sim.mjs` | passed: 30/30 |
| `test-honeywell.mjs` | passed: 78 tests, 0 failures |
| `test-rollfit.mjs` | passed: 0 failed |
| `test-signin.mjs` | passed |
| `test-site.mjs` | passed |
| `test-tracking.mjs` | passed: 143 samples, 0 failures |
| `test-webprint.mjs` | passed: 17 node tests + 5 browser checks, 0 failed |

No failures on the base commit.

## Added in Step 0 (pass on the base commit)

- `tests/test_labels_regression.py` with `tests/data/label_golden.json`: SHA-256 of the rendered images of
  every seeded and `roll40` template at 203 and 300 dpi, 1-bit and anti-aliased, with the sample context
  and with fixtures created through the API. The file records the fonts and library versions it was made
  with; on another machine the test is skipped, saying so.
- `tests/test_templating.py` with `tests/data/template_cases.json`: the legacy template cases (ids
  `legacy-*`) as the base commit's renderer prints them.

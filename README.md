# Release media

Charts for the GitHub releases of runcell. Do not delete this branch: the release notes load the images from it.

- `1.16.1/data`: the measured numbers. `before` is `runcell` 1.16.0, `postgres-concurrency` 0.1.0 and `postgres-credentials` 0.3.0. `after` is 1.16.1, 0.1.1 and 0.3.1.
- `1.16.1/benchmark.mjs`: the script that measured them. Run it with the path of a built checkout, and with `PGURL` for the database tests.
- `charts.py` draws the images from the data and `1.16.1/copy.json`.

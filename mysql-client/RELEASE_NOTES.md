## 2026.12.21.1

**Security:** Bumped `mysql2` from 3.24.6 to 3.27.0 to fix GHSA-f763-mv98-7rv9 (SQL injection under the
server's `NO_BACKSLASH_ESCAPES` SQL mode).

## 2026.10.29.1

**Added:** First release. `check`, `query` and `schema` connect to a MySQL or Aurora MySQL endpoint, run read-only
parameterized queries and record table metadata as swamp data.

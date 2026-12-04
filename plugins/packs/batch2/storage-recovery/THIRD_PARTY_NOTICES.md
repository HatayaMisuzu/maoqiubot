# Third-party notices

No upstream executable or source code is contained in this package ZIP. The independently tested backend calls separately installed official command-line tools:

- **rclone 1.76.0**, copyright Nick Craig-Wood and contributors, MIT. Exact source license inspected at <https://raw.githubusercontent.com/rclone/rclone/v1.76.0/COPYING>.
- **restic 0.20.0**, copyright Alexander Neumann and contributors, BSD-2-Clause. Exact source license inspected at <https://raw.githubusercontent.com/restic/restic/v0.20.0/LICENSE>.

If later distributing either binary, include its notices and the notices/obligations of the exact Go dependency build. This package currently distributes neither, so the ZIP does not imply redistribution clearance for all upstream transitive code. Official tool downloads, checksums, version output, platform limits, and incomplete vulnerability review are recorded in [DEPENDENCIES.md](DEPENDENCIES.md).

The original adapter, tests, configuration plan, and Skill use the package's MIT [LICENSE](LICENSE).

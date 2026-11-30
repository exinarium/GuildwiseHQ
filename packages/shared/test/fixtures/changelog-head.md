# Changelog

All notable changes to Guildwise HQ are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses semantic versioning.

## [Unreleased]

Runner 0.1.62. No migrations and no new environment variables.

### Added

- Release notes fixture. A frozen copy of a reopened CHANGELOG head with its runner line, so a release that moves the real `[Unreleased]` section can never break the test that reads it.

### Fixed

- The runner line is kept once. Releasing the head sets the runner version in the intro instead of adding a second line.

## [1.8.0] - 2026-11-15

Runner 0.1.61.

### Added

- An earlier release, left as it is by the release of the head above.

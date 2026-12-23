# Changelog

## [1.0.3](https://github.com/abruption/oci-cost-cli/compare/v1.0.2...v1.0.3) (2026-12-23)


### Bug Fixes

* **ci:** isolate release permissions and use patched Node.js runtimes ([#82](https://github.com/abruption/oci-cost-cli/issues/82)) ([54494c5](https://github.com/abruption/oci-cost-cli/commit/54494c5eebf0f459f044a8200993f27e6cacb30a))
* **cron:** preserve existing jobs when crontab reads fail ([#85](https://github.com/abruption/oci-cost-cli/issues/85)) ([be18dab](https://github.com/abruption/oci-cost-cli/commit/be18dab5643edf4343a866323f6d00c2b84bd027)), refs [#84](https://github.com/abruption/oci-cost-cli/issues/84)

## [1.0.2](https://github.com/abruption/oci-cost-cli/compare/v1.0.1...v1.0.2) (2026-12-17)


### Bug Fixes

* **http:** reject interrupted OCI and Telegram responses ([#78](https://github.com/abruption/oci-cost-cli/issues/78)) ([db5377f](https://github.com/abruption/oci-cost-cli/commit/db5377f0a480eefaac620e26de139604493ae33f)), refs [#74](https://github.com/abruption/oci-cost-cli/issues/74)
* **report:** fail when no usage query succeeds ([#76](https://github.com/abruption/oci-cost-cli/issues/76)) ([22bd600](https://github.com/abruption/oci-cost-cli/commit/22bd6007a882e08a1a46d08d8b9138fee0c7f19e)), refs [#73](https://github.com/abruption/oci-cost-cli/issues/73)
* **telegram:** split long reports within Bot API limits ([#79](https://github.com/abruption/oci-cost-cli/issues/79)) ([2660394](https://github.com/abruption/oci-cost-cli/commit/26603948f9a8978643a2bbbaaf1b88f2dee5032d)), refs [#75](https://github.com/abruption/oci-cost-cli/issues/75)

## [1.0.1](https://github.com/abruption/oci-cost-cli/compare/v1.0.0...v1.0.1) (2026-12-17)


### Bug Fixes

* count each SKU cost bucket once across usage units ([#69](https://github.com/abruption/oci-cost-cli/issues/69)) ([6f80e22](https://github.com/abruption/oci-cost-cli/commit/6f80e2274d04ba3cf5aa44163799878cad53f430)), refs [#66](https://github.com/abruption/oci-cost-cli/issues/66)
* exit nonzero when all OCI profile queries fail ([#68](https://github.com/abruption/oci-cost-cli/issues/68)) ([5ba67ba](https://github.com/abruption/oci-cost-cli/commit/5ba67babe71320ea58130038e1bbfc05194be6b0)), refs [#67](https://github.com/abruption/oci-cost-cli/issues/67)

## [1.0.0](https://github.com/abruption/oci-cost-cli/compare/v0.5.1...v1.0.0) (2026-10-28)


### ⚠ BREAKING CHANGES

* require patched Node runtimes and update brace-expansion ([#64](https://github.com/abruption/oci-cost-cli/issues/64))

### Bug Fixes

* require patched Node runtimes and update brace-expansion ([#64](https://github.com/abruption/oci-cost-cli/issues/64)) ([309cfee](https://github.com/abruption/oci-cost-cli/commit/309cfee87682586d7d8bcba34ba04554398c9c1d))

## [0.5.1](https://github.com/abruption/oci-cost-cli/compare/v0.5.0...v0.5.1) (2026-10-04)


### Bug Fixes

* harden OCI reporting, credentials, and cron ([#58](https://github.com/abruption/oci-cost-cli/issues/58)) ([5b4e214](https://github.com/abruption/oci-cost-cli/commit/5b4e214d77c5609c66c0fa984e7110b4ded8c70e))

## [0.5.0](https://github.com/abruption/oci-cost-cli/compare/v0.4.4...v0.5.0) (2026-09-27)


### Features

* add update subcommand for self-updating via npm (v0.4.0) ([#15](https://github.com/abruption/oci-cost-cli/issues/15)) ([067b1d6](https://github.com/abruption/oci-cost-cli/commit/067b1d6ab0ef5b8d715c3d0ad25033d7aa3ad7ac))
* agent-friendly CLI options and Telegram formatting (v0.3.0) ([#11](https://github.com/abruption/oci-cost-cli/issues/11)) ([757012d](https://github.com/abruption/oci-cost-cli/commit/757012d9a45069c6b1c8b5db384ad26525e08cfe))
* initial implementation of oci-cost-cli ([1a77b16](https://github.com/abruption/oci-cost-cli/commit/1a77b16b6ce49faf87cbb46bd7b9d3698512b7be))


### Bug Fixes

* generate test RSA key at runtime, fix Windows CI failures ([#1](https://github.com/abruption/oci-cost-cli/issues/1)) ([#2](https://github.com/abruption/oci-cost-cli/issues/2)) ([79a8c7e](https://github.com/abruption/oci-cost-cli/commit/79a8c7ec62397e91c69686b5a3b7bd71f90c896d))
* harden flag parsing, currency aggregation, and cron lifecycle ([#28](https://github.com/abruption/oci-cost-cli/issues/28)) ([eb9408c](https://github.com/abruption/oci-cost-cli/commit/eb9408c5af7078d0bad61ea1eb6042805e04f221))
* honor -h/--help anywhere in argv before any subcommand runs ([#19](https://github.com/abruption/oci-cost-cli/issues/19)) ([a96e651](https://github.com/abruption/oci-cost-cli/commit/a96e65162d654dfd88d99a685a63b0519fdbb455))
* low-priority backlog — timeouts, config parser, dead code, lint, type mismatches ([#31](https://github.com/abruption/oci-cost-cli/issues/31)) ([26fd3e2](https://github.com/abruption/oci-cost-cli/commit/26fd3e222d3639b8dd1e943ec75e468dd5ed26c5))
* shell-quote crontab command args and validate --month range ([#25](https://github.com/abruption/oci-cost-cli/issues/25)) ([c67b0b2](https://github.com/abruption/oci-cost-cli/commit/c67b0b295c718fda8aeea2b24e8174f60ed23395))

## [0.4.4](https://github.com/abruption/oci-cost-cli/compare/v0.4.3...v0.4.4) (2026-07-03)


### Bug Fixes

* low-priority backlog — timeouts, config parser, dead code, lint, type mismatches ([#31](https://github.com/abruption/oci-cost-cli/issues/31)) ([ece15ed](https://github.com/abruption/oci-cost-cli/commit/ece15ed2b97a76e37f1682a8ca15d6dc61d9b4e0))

## [0.4.3](https://github.com/abruption/oci-cost-cli/compare/v0.4.2...v0.4.3) (2026-07-03)


### Bug Fixes

* harden flag parsing, currency aggregation, and cron lifecycle ([#28](https://github.com/abruption/oci-cost-cli/issues/28)) ([ff6d028](https://github.com/abruption/oci-cost-cli/commit/ff6d02888462cd5dc7736c5dcbad782e3441b910))

## [0.4.2](https://github.com/abruption/oci-cost-cli/compare/v0.4.1...v0.4.2) (2026-07-02)


### Bug Fixes

* shell-quote crontab command args and validate --month range ([#25](https://github.com/abruption/oci-cost-cli/issues/25)) ([9b1a751](https://github.com/abruption/oci-cost-cli/commit/9b1a751576ccf03b317774597ab11cfe7217d9fe))

## [0.4.1](https://github.com/abruption/oci-cost-cli/compare/v0.4.0...v0.4.1) (2026-07-02)


### Bug Fixes

* honor -h/--help anywhere in argv before any subcommand runs ([#19](https://github.com/abruption/oci-cost-cli/issues/19)) ([f11f59a](https://github.com/abruption/oci-cost-cli/commit/f11f59aca0237baac7e4a4c18d2f3a15d21fc40e))

## [0.4.0](https://github.com/abruption/oci-cost-cli/compare/v0.3.0...v0.4.0) (2026-07-01)


### Features

* add update subcommand for self-updating via npm (v0.4.0) ([#15](https://github.com/abruption/oci-cost-cli/issues/15)) ([d3ba868](https://github.com/abruption/oci-cost-cli/commit/d3ba868c7687d65d64bb4631ab2239db53b048fe))

## [0.3.0](https://github.com/abruption/oci-cost-cli/compare/v0.2.0...v0.3.0) (2026-07-01)


### Features

* agent-friendly CLI options and Telegram formatting (v0.3.0) ([#11](https://github.com/abruption/oci-cost-cli/issues/11)) ([23e05e8](https://github.com/abruption/oci-cost-cli/commit/23e05e8a810ad814986f9a9c955ff555e6f916f1))

## [0.2.0](https://github.com/abruption/oci-cost-cli/compare/v0.1.0...v0.2.0) (2026-07-01)


### Features

* initial implementation of oci-cost-cli ([1a77b16](https://github.com/abruption/oci-cost-cli/commit/1a77b16b6ce49faf87cbb46bd7b9d3698512b7be))


### Bug Fixes

* generate test RSA key at runtime, fix Windows CI failures ([#1](https://github.com/abruption/oci-cost-cli/issues/1)) ([#2](https://github.com/abruption/oci-cost-cli/issues/2)) ([1e915c0](https://github.com/abruption/oci-cost-cli/commit/1e915c042215a8881bf8222ae68440b1ba0570c4))

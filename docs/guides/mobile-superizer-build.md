# Superizer в сборках мобильного клиента

Модули `mobile-client` указывают зависимости Superizer по координатам Maven из
`mobile-client/gradle/libs.versions.toml`. Версия `superizer` общая для всех модулей библиотеки.
В `mobile-client/settings.gradle.kts` есть два способа получить эти зависимости:

- При совместной разработке Gradle может подставить исходники из `SUPERIZER_DIR`,
  `mobile-client/superizer` или соседнего с `mobile-client` каталога `superizer`. Порядок важен,
  если есть несколько копий. В таком режиме собирается содержимое выбранного каталога.
- Сборки Google Play и TestFlight включают `SUPERIZER_FROM_MAVEN=1` в
  `mobile-client/.github/workflows/android-play.yml` и `ios-testflight.yml`. Gradle берёт ровно ту
  опубликованную версию, которую указали в каталоге. Это позволяет повторить сборку того же коммита
  клиента с той же версией библиотеки. Для GitHub Packages workflow передаёт `GITHUB_TOKEN` с
  `packages: read`. Если задан `SUPERIZER_PACKAGES_TOKEN`, он имеет приоритет.

Обновлять каталог можно после того, как шаг `Publish <версия>` в workflow `publish` репозитория
[`adminization/superizer`](https://github.com/adminization/superizer/actions/workflows/publish.yml)
завершился успешно. Коммит в `master` запускает публикацию, а номер пакета определяет сам workflow.
Если Gradle не может скачать пакет, сначала сверьте версию из ошибки с опубликованной. При
`401` или `403` проверьте доступ токена к пакету. Для локальной проверки в режиме Maven можно
использовать ту же версию из `mavenLocal` или задать `SuperizerPackagesUsername` и
`SuperizerPackagesPassword` в пользовательском `~/.gradle/gradle.properties`.

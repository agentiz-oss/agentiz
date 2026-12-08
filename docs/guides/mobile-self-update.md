# Самообновление Android-приложения из GitHub Releases (Superizer `updates`)

Как устроено обновление мобильного клиента в обход стора, почему именно так, и что нужно сделать,
чтобы то же самое получило любое другое приложение на Superizer (`openpost-app`, `touch-vn`,
`unitool`, `restoapp-touch`…). Механизм живёт в Superizer начиная с **0.13.0**, модуль
`cx.m42.superizer:updates`; англоязычный справочник API — `docs/05-host-api.md` Superizer, раздел
«Updates outside a store».

## Что видит человек

Приложение, поставленное из APK с GitHub, раз в 6 часов (на выходе на передний план) смотрит
релизы репозитория, берёт самый новый `android-<versionCode>` с файлом `update.json` и, если он
новее установленного, показывает диалог «Вышла сборка N». «Обновить» скачивает APK, проверяет его
и отдаёт системному установщику; Android просит подтвердить (в первый раз — ещё и разрешить
«установку неизвестных приложений»). После установки процесс убит, и уведомление «Обновлено до
сборки N» возвращает в приложение одним нажатием. В Настройках есть раздел «Обновления»: какая
сборка стоит, что есть на GitHub, «Проверить обновления», ссылка на релизы.

## Из чего это состоит

**Публикующая сторона — CI приложения.** В том же прогоне, что отправляет бандл в Google Play,
собирается APK, проверяется и публикуется GitHub-релизом:

- тег `android-<versionCode>` — **тот же номер**, что уходит в Play в этом прогоне, поэтому
  «сборка 1042» — один бинарь в обоих каналах;
- два ассета: `<app>-<versionCode>.apk` и `update.json`;
- `update.json` пишется **из самого подписанного APK**, а не из исходников: `versionCode`,
  `versionName`, `apk` (имя ассета), `sha256`, `size`, `signer` (SHA-256 сертификата подписи из
  `apksigner verify --print-certs`), `minSdk` (из `aapt2 dump badging`).

У нас это шаги «Verify the APK and write update.json» и «Publish the APK to GitHub Releases» в
`mobile-client/.github/workflows/android-play.yml`. Релиз создаётся **до** выкладки в Play: сбой
Play не должен задерживать телефоны, которые с Play не связаны. Повторный прогон того же
`run_number` перезаливает ассеты (`--clobber`), а не падает на существующем теге.

**Читающая сторона — Superizer `updates`.**

| Что | Где | Зачем |
|---|---|---|
| `GithubReleases(repository, tagPrefix)` | `commonMain` | разбор списка релизов и `update.json`; чистый Kotlin, тесты на desktop |
| `AppUpdates` | `commonMain` | состояние (что доступно, идёт ли загрузка, сообщение) и жесты |
| `UpdateMessage` | `commonMain` | сообщения — типом, а не готовой фразой: язык может смениться, пока сообщение на экране |
| `UpdatesSection`, `UpdateOverlay` | `commonMain` | секция Настроек и диалоги, нарисованы компонентами `ui-kit` |
| `UpdateStrings` | `commonMain` | свои таблицы en/ru/es (не в `HostStrings`: `ui` не должен зависеть от модуля, который берут не все) |
| `AndroidAppUpdates.get(context, source)` | `androidMain` | загрузка, проверка, `PackageInstaller`; один на процесс |
| `InstallResultReceiver`, `UpdatedReceiver` | `androidMain` | ответ установщика и «приложение обновлено» |

Перед установкой проверяется: размер и SHA-256 совпадают с `update.json`; пакет — этот же;
`versionCode` APK равен заявленному; **подпись APK совпадает с подписью установленного
приложения**. Релиз отбрасывается, если `update.json` описывает другой релиз, если APK не
приложен к нему, если `minSdk` выше, чем у телефона. Ассеты берутся только с
`https://github.com/<repo>/releases/download/` — ссылка на чужой хост не принимается.

## Почему отдельный тип сборки, а не флажок

Google Play **запрещает** приложению, которое он распространяет, обновлять себя мимо Play, а
разрешение `REQUEST_INSTALL_PACKAGES` в Play-манифесте требует отдельной декларации. Поэтому:

- в приложении есть build type `github` (`initWith(release)`) — только он публикуется на GitHub;
- **библиотека не объявляет в своём манифесте ничего**: манифест библиотеки сливается во все
  варианты, включая Play. Разрешение и оба ресивера объявляет манифест `github`-сборки самого
  приложения;
- зависимость на `cx.m42.superizer:updates` подключена **только** к `github`-сборке, так что в
  Play-бандле нет и кода;
- CI падает, если `REQUEST_INSTALL_PACKAGES` окажется в Play-манифесте или пропадёт из `github`.

## Ограничения, которые надо знать

- **Телефон с Play-установкой не перейдёт на GitHub-APK поверх.** Play App Signing переподписывает
  то, что доставляет Play, ключом Google, а GitHub-APK подписан upload-ключом; Android отказывает в
  обновлении с другой подписью. Нужно один раз удалить приложение. Приложение говорит об этом
  прямо (`UpdateMessage.OtherKey`), а не падает с невнятной ошибкой.
- **Для GitHub-канала upload-ключ — это и есть ключ подписи.** Сброс upload-ключа в Play Console
  (или его потеря) означает: все, кто ставил с GitHub, переустанавливают приложение один раз.
- **Репозиторий должен быть публичным**: приложение читает API релизов без токена (лимит GitHub —
  60 запросов в час с IP, проверка раз в 6 часов в него укладывается).
- iOS этого не умеет в принципе (Apple не разрешает ставить сборки мимо App Store/TestFlight);
  desktop можно добавить позже на тех же релизах, wasm не нужен.

## Как подключить к другому приложению на Superizer

1. **Версия.** Superizer ≥ 0.13.0 и строка в `gradle/libs.versions.toml`:
   `superizer-updates = { module = "cx.m42.superizer:updates", version.ref = "superizer" }`.
2. **Тип сборки** в `composeApp/build.gradle.kts`, внутри `android {}`:
   ```kotlin
   buildTypes {
       create("github") {
           initWith(getByName("release"))
           matchingFallbacks += "release"   // у библиотек нет варианта github
       }
   }
   sourceSets {
       // Обязательно явно: путь KMP `src/androidGithub` применяется позже, чем AGP собирает
       // манифесты вариантов, и без этой строки APK молча остаётся без разрешения и ресиверов.
       getByName("github").manifest.srcFile("src/androidGithub/AndroidManifest.xml")
   }
   ```
3. **Зависимость только в `github`**, внутри `kotlin { sourceSets { … } }` — лениво, потому что
   Kotlin source set типа сборки появляется только после блока `android {}`:
   ```kotlin
   matching { it.name == "androidGithub" }.configureEach {
       dependencies { implementation(libs.superizer.updates) }
   }
   ```
4. **Манифест** `composeApp/src/androidGithub/AndroidManifest.xml`: `REQUEST_INSTALL_PACKAGES`,
   `cx.m42.superizer.updates.InstallResultReceiver` и `cx.m42.superizer.updates.UpdatedReceiver`
   с `MY_PACKAGE_REPLACED` (точный текст — в `docs/05-host-api.md` Superizer).
5. **Прослойка в приложении**, чтобы `androidMain` (общий для Play и GitHub) не ссылался на
   библиотеку. У нас:
   - `androidMain/.../update/SelfUpdate.kt` — интерфейс: `section`, `Overlay(langTag)`, `onForeground()`;
   - `androidGithub/.../update/GithubSelfUpdate.kt` — реализация поверх
     `AndroidAppUpdates.get(context, GithubReleases("owner/repo", "android-"))`;
   - `androidRelease/…` и `androidDebug/…/NoSelfUpdate.kt` — `createSelfUpdate() = null`.
6. **Встраивание в хост**: секцию — в `hostSection(...)` при сборке Superizer (у нас
   `AgentizAppHost(platformSections = …)`), оверлей — поверх шелла **внутри темы** (`HostTheme`),
   иначе диалог `ui-kit` нарисуется без цветов; `onForeground()` — из `Activity.onResume`.
7. **CI**: собрать `assembleGithub`, проверить и написать `update.json`, опубликовать релиз —
   скопировать два шага из `mobile-client/.github/workflows/android-play.yml`, поменяв имя пакета
   и APK. Workflow нужно `permissions: contents: write`.

## Как проверить и где искать, если не работает

- **Локально**: `./gradlew :composeApp:assembleGithub :composeApp:assembleRelease`, затем
  `aapt2 dump badging <apk> | grep INSTALL_PACKAGES` — должно быть в `github` и **не** быть в
  `release`; в `github`-APK `aapt2 dump xmltree --file AndroidManifest.xml` показывает оба ресивера
  `cx.m42.superizer.updates.*`.
- **Релиз**: `https://github.com/<repo>/releases/download/android-<N>/update.json` — `sha256` и
  `size` должны совпадать со скачанным APK.
- **На телефоне**: удалить Play-версию, поставить APK из релиза, выпустить следующую сборку
  (любой пуш в `main`), открыть приложение — диалог «Вышла сборка N+1»; или Настройки →
  «Обновления» → «Проверить обновления».
- «Не предлагает обновиться» — по порядку: есть ли у релиза `update.json`; не помечен ли он
  draft/prerelease; совпадает ли тег с `versionCode` в `update.json`; не нажимали ли «Позже» для
  этой сборки (тогда автоматически не предложит, но в Настройках она есть).
- «Подписан другим ключом» — приложение стоит из Play (или подписано другим ключом); лечится
  только удалением и установкой APK вручную.

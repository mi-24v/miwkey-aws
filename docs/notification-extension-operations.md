# 通知 extension の適用・復旧

[設計と契約](specs/notification-extension-aws-integration-design.md) に対応する運用手順。2026 年 11〜12 月の本番適用・復旧演習・通知 import の実績は [§9](#9-本番適用の記録) を参照する。

## 1. 適用前の入力とホスト変更

- `hostprops.json` の `amiId` は必須。対象リージョンの ECS-optimized AL2023 ARM の実体、ECS / SSM agent、容量、EFS、Spot draining を確認する。AMI 更新は明示変更とする。コンテナから EC2 IMDS（`169.254.169.254`）へのアクセス遮断と、ECS task role 資格情報エンドポイント（`169.254.170.2` + `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`）の正常動作を個別に確認する。EC2 instance profile の資格情報と ECS task role の資格情報を混同しない（[AWS 公式資料](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html)）。
- ホスト変更は [ASG とホストの制約](asg-stabilization.md) に従い、明示 AMI 入力と容量変更を含む独立したホスト用差分だけを適用する。extension の設定・リソースが Change Set に含まれないことを確認する。
- コンテナ別・migration・extension・両 proxy・TLS のピークから予約値を決める。候補最小ホストへの適合、デプロイ中の最大台数が現行 maxCapacity 4 に収まることを確認する。AL2023 の実登録 CPU / memory は入れ替え後にも照合し、不足なら (2) に進まず予算を見直す。
- Change Set で ASG 非 replace と rolling update を確認する。入れ替え中も Misskey 2 タスクの distinct instance 配置と ALB healthy を維持する。
- 非機密の入力は FQDN、Cloudflare zone ID、固定サービス名、namespace、公開 image digest と arm64 対応、計測した budgets、ACME 連絡先、実際の alarm 購読先、renewalDays / warningDays とする。
- 公開 workflow、package 公開設定、GitHub 認証情報を使わない匿名 token / manifest 取得、digest とコードの対応を確認する。ローカルイメージ ID は公開 digest の代わりにしない。
- token は対象 zone の DNS:Edit に限定し、帯域外で専用 secret に投入する。secret・JWT・PEM・鍵・token・通知 payload はコマンド例、出力、ログ、例外本文へ出さない。
- 比較・回帰検証は `runtime-pins.json` に対応する固定 Node 24 / AL2023 / x86_64・OpenSSL 3.5.8 のイメージで行う。host の Node / OpenSSL の結果で置き換えない。native-only vendor の更新時は、上流由来・license・差分・tarball の再生成と lock integrity、実際の配布物と production 監査を照合する。

## 2. 段階適用と再入場

各段階を別の CloudFormation 更新にする。extension のデプロイと Misskey main の切り替えを同じ Change Set に含めない。
両タスク定義が変わる場合は、まず `stage: "service"` とし、Misskey の web・migration イメージを稼働中の旧版に固定して extension 用の Change Set を作る。Misskey 本体のイメージ指定は stage と独立しているため、適用前に両タスク定義の差分を確認する。Service Connect に必要な `ecs:Poll` のホストロールへの追加は、この更新に含められる。extension の疎通確認後に `client` 用の Change Set を生成し直す。完了済みの bootstrap や有効な証明書は引き継ぐ。scheduled の運用開始後は、§3 の停止・排出を先に行う。

| stage | 適用と次へ進む確認 |
| --- | --- |
| `bootstrap` | テーブル・JWT / 証明書 / ACME / token secret、namespace、issuer・alarm、3 ログを作る。Schedule 無効、extension サービスなし。staging 有効なら予行専用 secret も作る |
| 発行（手動） | `{"mode":"bootstrap","staging":true}` で予行し、公開 DNS の伝播、所有 TXT の削除、staging 専用 trust を確認する。続けて `{"mode":"bootstrap"}` で本番アカウントと検証済み証明書を準備する。どちらも ECS デプロイなし |
| `service` | staging を false にして予行 secret を除去する。証明書 secret の現行版を示す `AWSCURRENT` の期限と FQDN を確認してから適用する。extension の 2 タスクが別ホストで healthy になり、起動ログが現行版と一致することを確認する。app / ingress の動的 hostPort と SSM 直接 CRUD を確認する |
| `client` | Misskey main に client 設定と URL / JWT secret を反映する。Misskey アプリコンテナから Service Connect / TLS / CRUD を検証する。Misskey 12.119 の client proxy 追加にもこの時点で容量が必要 |
| `scheduled` | 受信可能な `alertEmail`、閾値、未来の `monitoringStart` を指定して日次発行と監視を有効にする。`alertEmail` と ACME 用の `accountEmail` は同じアドレスでもよい |

`extensionprops.json` の `monitoringStart` は UTC 秒精度（例 `2026-12-12T16:30:00Z`）で指定する。CDK は `toISOString()` で変換する。Change Set の Scheduler `StartDate` がミリ秒付き（`2026-12-12T16:30:00.000Z`）になっていることを確認する。時刻が過ぎた場合は未来の時刻で Change Set を作り直す。

`/ecs/miwkey-extension/app`、`/ecs/miwkey-extension/service-connect`、`/ecs/miwkey/service-connect` は bootstrap から常設、Retain / 180 日。
この 3 ログは通常の client → service → bootstrap と再適用でも削除・再作成せず、段階的な re-entry を保つ。
ただし bootstrap 全体の除去、作成失敗、スタック削除後は Retain されたログ・テーブル・secret を先に確認し、必要な import 等を行う。同名リソースの自動取り込みや無条件の再作成は期待しない。

`service` 以降は、`ecs:cluster` のコンテキスト値を渡さずに対象クラスターの `task-set` ARN に対する EC2 インスタンスロールの `ecs:Poll` を評価し、許可を確認する。現在の CDK は同ロールにクラスター条件なしで `ecs:Poll`（`Resource: "*"`）を付与する。条件付き許可だけを生成する旧テンプレートを適用する必要がある場合は、スタックの管理外で付与された実効権限を先に確認する。 [AWS の Service Connect 要件](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service-connect-concepts-deploy.html)

破壊的な切り替え前の確認には、日次更新と rollback の演習（§3・§5）、新 Misskey イメージでの実際の NotificationService の隔離検証、snapshot / dump の復元予行を含める。DB 移行と import は §7 に従う。
本体の切り替え前に、実行ユーザー `misskey` が EFS の設定ファイルと CA バンドルを読めることを確認する。Change Set で、同一 digest を指定した本体・migration コンテナと、意図したサービス・IAM の差分を確認する。切り替え後の段階再適用には切り替え済みのコードと本体 digest を使う。

## 3. 更新の停止・排出と監視再開

CloudFormation 更新、`reconcile`、証明書 rollback の前に次を行う。予約同時実行数 1 や DescribeStacks は CloudFormation とのロックにはならない。

1. テンプレート側で stage を client 等にして Schedule を止める。コンソールだけの一時変更に頼らず、手動起動も止める。
2. 停止時点から 60 秒（Scheduler）+ 60 秒（Lambda 非同期イベント）+ 900 秒（timeout）= 1020 秒を保守的に待つ。または待機イベント・実行中がゼロであることを証明する。Invocations / ConcurrentExecutions / AsyncEventsReceived / AsyncEventAge / AsyncEventsDropped、issuer ログと SSM 状態を照合し、実行中ゼロだけで排出完了にしない。
3. CloudFormation が CREATE_COMPLETE / UPDATE_COMPLETE / UPDATE_ROLLBACK_COMPLETE のいずれかであることを確認する。通常のスタック更新では extension の health と rollout 完了も確かめる。障害復旧の前提は §4・§5 に従い、復旧前の health を要求しない。
4. Schedule は停止したまま更新を完了させる。安定と health を確認後、別の後続更新で scheduled に戻す。再有効化ごとに新しい `monitoringStart` を指定し、古い日時を流用しない。

日次処理は発行と反映を分ける。unknown・容量不足・mismatch・pending があっても閾値内の証明書は発行・昇格する。
昇格後も旧 pending は残り、新版が閾値外なら翌日に再発行しない。起動ログと全タスクが一致するまで反映成功にしない。

`ApplyFailure=0` の requested / pending / deferred は成功を意味しない。反映未解決から 2 日で ApplyDelay が通知する。
旧 pending が COMPLETED でも unknown が残れば自動反映は止まり続けるため、ログ・容量・原因を調査し、必要なら §4 の手動 reconcile に進む。
circuit breaker rollback 後は failed deployment が replaced と見え、ApplyDelay 側で通知される場合がある。

MissingTelemetry は scheduled 専用で actions 常時有効。48 時間の猶予と日次 2/2 評価による約 72 時間の検出窓を見込み、warningDays は 3 より大きく、renewalDays より小さくする。
Heartbeat は scheduled 起動だけが出すため、bootstrap / reconcile は日次処理の稼働証明にならない。
CloudWatch の TIME_SERIES / EPOCH 式を含むアラームの作成結果を確認する。SNS は購読が確認済みになってからテスト publish でメール受信を確認する。続けて、SNS 通知だけを行う証明書アラームを `SetAlarmState` で一時的に ALARM にし、アクション履歴とメール受信を確認する。欠測や失敗を自然検知した場合の発火時刻は別途評価する。

強制更新の演習は、更新前の `AWSCURRENT` を控え、`{"mode":"scheduled","force":true}` を 1 回実行する。新版の昇格から ECS の反映完了まで追い、§4 と同じ基準で全タスクの証明書を照合する。旧版への復帰は §5、日次処理の再開はこの節の手順で行い、再開後は手動起動と区別して Scheduler による最初の実行と Heartbeat を確認する。

## 4. 反映不明・失敗からの reconcile

1. §3 の停止・排出を行う。安定した CloudFormation と、`status=PRIMARY` が明示された唯一の deployment が COMPLETED または FAILED であることを確認する。status 欠落を PRIMARY とみなさず、並行更新・複数 deployment のまま実行しない。
2. `AWSCURRENT` の VersionId・証明書と、SSM `/miwkey/extension/<serviceName>/certificate-state` の JSON、現在の PRIMARY deployment ID を読み直す。SSM の `attemptedAt` / `unresolvedSince` は Unix epoch 秒、証明書 metadata の `notAfter` は UTC 秒精度 Z のまま扱う。PEM は表示・記録しない。
3. state token は `pending.intentId` を優先し、なければ `recoveryToken` を使う。pending なしでは未解決状態（`unresolvedSince`）も必要。旧 state に両 token がなければ復旧 guard を通らないため、文字列 `None` 等で代用したり SSM を手で捏造せず、固定 HEAD の状態 schema に沿って確認する。
4. Lambda を RequestResponse で 1 回呼び出す。値は直前に確認した非機密の識別子で置き換える。

```json
{
  "mode": "reconcile",
  "recovery": {
    "expectedVersionId": "CURRENT_CERTIFICATE_VERSION_ID",
    "expectedStateToken": "PENDING_INTENT_ID_OR_RECOVERY_TOKEN",
    "expectedDeploymentId": "SOLE_PRIMARY_DEPLOYMENT_ID",
    "quiescenceConfirmed": true
  }
}
```

`quiescenceConfirmed` は排出を実際に確認した場合だけ true にする。force / staging は付けない。
reconcile は証明書を発行せず、証拠がそろえば完了記録、そうでなければ現行証明書を再検証してデプロイを 1 回要求する。
期限切れなら、先に `{"mode":"bootstrap","force":true}` で検証済み新版を保存し、VersionId・SSM・PRIMARY を読み直す。

5. API 応答だけで成功とせず、唯一の deployment の明示的な `status=PRIMARY` と COMPLETED、desired 数以上の全 RUNNING タスクの startedBy・VersionId・fingerprint・notAfter が現行版と一致することを確認する。unknown・旧版・不足を成功に含めない。

要求に使った token は intent の保存で消費され、明確な API 拒否後にも再利用できない。版変更・完了でも復旧条件が失効する。
前提不一致で拒否された場合も同じイベントをループ再送せず、状態と識別子を再取得して原因を確認する。

## 5. 証明書とサービスの rollback

当面は CTO 判断の `documented_direct_ecs_rollback` を使う。既存の旧版復帰手順を具体化し、新たな rollback モードを追加しないためであり、Jev の選択確率を根拠にした決定ではない。

1. §3 のとおり Schedule・手動起動を止めて排出する。
2. 以前の版の鍵一致、SAN、公開ルート、現在も期限内であることを検証し、その版を `AWSCURRENT` に戻す。有効な版がなければ bootstrap force で検証済み新版を発行する。
3. 運用者が対象 ECS サービスへ `forceNewDeployment` を 1 回要求する。
4. 唯一 PRIMARY の COMPLETED と、desired 数以上の全 RUNNING タスクがその deployment に属し、VersionId・fingerprint・notAfter が戻した版と一致することを確認する。
5. 原因解消までは Schedule を停止維持する。確認のために scheduled モードを手動起動しない。旧版が更新閾値内なら直ちに再発行され得る。
6. 原因解消後、再開すると通常発行が再び起こり得ることを確認し、§3 の新しい monitoringStart を伴う後続更新で再開する。SSM と現在タスクの状態も再照合する。

期限切れ版・平文 HTTP には戻さない。circuit breaker は task revision を戻しても `AWSCURRENT` を戻さない。
通常更新の失敗は以前の COMPLETED revision があれば circuit breaker の対象となる。初回作成には戻り先がないため CloudFormation rollback で作成を取り消す。
(2) の取り消しでは Misskey の client 設定を外して再デプロイするが、テーブルと secret は残す。
(1) の AMI 復帰もローリングとし、保守終了済み AL2 を恒久的な戻り先にしない。
(3) の破壊的 DB 移行後に CloudFormation が rollback した場合や旧イメージへ手動で戻す場合は、書き込み停止を維持する。旧イメージと移行後の DB の互換性を確認できていない場合は、事前に用意した手順で切り替え前の snapshot から復旧する。

クラスター条件付きの `ecs:Poll` だけを持つテンプレートへ戻す可能性がある間は、スタック管理外の実効権限を維持する。切り戻し前と rollback 後に、`ecs:cluster` のコンテキスト値を渡さず対象 `task-set` ARN への `ecs:Poll` を再評価する。実効権限を確認してから復旧後の運用を再開する。

JWT 更新は別操作で、書き込み・読み出しを計画停止 → secret 更新 → 両サービスを片方ずつ更新 → 全タスクと認証を確認 → 再開とする。
rollback も両側を同じ旧値 / 固定 version に戻す。初回実施前に停止の実現方法と許容時間を決める。

## 6. 接続・DNS の確認

SSM 直接接続は app の `networkBindings`（container port 8080）から動的 hostPort を調べ、そのタスクを実行している EC2 自身へ `AWS-StartPortForwardingSession` で転送する。踏み台は不要。リモートホスト向けドキュメントに `127.0.0.1` を指定すると SSM agent に拒否される。

```bash
aws ssm start-session --profile "$AWS_PROFILE" --target "$INSTANCE_ID" \
  --document-name AWS-StartPortForwardingSession \
  --parameters "portNumber=$APP_HOST_PORT,localPortNumber=$LOCAL_PORT"
```

運用者端末の hosts に一時的に `127.0.0.1 <extension-fqdn>` を追加し、必要なら NO_PROXY に含め、importer を `https://<extension-fqdn>:<localPort>` で接続する。
proxy ingress や `https://localhost` は使わず、終了後は hosts を戻す。タスク・ホスト交代時は特定し直す。
既存の `--secret` 入力には argv 露出があるため専用端末を使い、secret を履歴・画面・ログに残さない。固定 bearer token は自動更新されない。

Service Connect の確認は別に、SSM で対象ホストへ入り、タスク ARN と名前で Misskey の `web` コンテナを特定する。
[確認スクリプト](notification-extension-client-smoke.cjs) を SSM ホストに置き、各 `web` コンテナで `sudo docker exec -i "$container_id" node < notification-extension-client-smoke.cjs` を実行する。メンテナンス表示を維持したまま実行できる。`PASS` 5 行と終了コード 0 を確認する。
スクリプトはコンテナ内の URL と secret を使い、OS 標準の名前解決と TLS 検証で alias に接続する。平文 HTTP と SAN 不一致の拒否を確認し、専用のテスト通知で作成・一覧・ID 指定取得（GSI）・既読更新・削除後の 404 を確認する。
secret・JWT・payload は出力しない。途中で失敗してもテスト通知の削除を試みる。削除結果を確認できない場合は、出力されたテスト通知 ID で確認する。
ECS Exec は追加せず、既存の enableExecuteCommand=false を維持する。
この標準 Node.js 検証に加え、実際の NotificationService を通す隔離検証を (3) 前に行い、切り替え後にもテスト通知で確認する。

### DNS の確認

DNS では公開 resolver から期待する TXT の伝播を確認する。初期待機だけで負のキャッシュを解消済みとしない。
確実な API 拒否と作成結果不明を区別する。HTTP 4xx（408 / 429 を除く）や `success:false` は検索・再試行せず失敗とし、結果不明のときだけ固有 comment と所有 tuple で検索する。POST は繰り返さない。
強制終了・作成応答不明・cleanup 失敗時は記録した record ID・固有 comment を調べ、name / type / content / comment がすべて一致する自分の TXT だけを削除する。
一致しないものや TXT 全体を消さない。既存 TXT・他の発行者の challenge を維持する。
POST の ID は返却 tuple の検証より先に追跡する。正規の 32-byte base64url DNS-01 digest は、単一の引用符対で囲まれた応答も同じ値と確認してから実際の tuple を記録する。削除直前は ID と name / type / content / comment の完全一致を確認する。表記変化、escape・分割文字列・不完全な応答は非機密の ID / name / comment を手掛かりに調べる。空・空白・欠損 ID では発行が失敗し、ID 不明（null）と name / comment を記録する。live staging で content の返却形式を公開 DNS の digest と照合する。ID だけで削除したり、記録済み tuple を書き換えたりしない。TXT content・token はログに出さない。

公開 trust bundle は certifi 2026.07.22 に固定され、Root YR / YE は未収録である。更新時は追加・削除するルートと実際の CA チェーンを確認し、同梱の `public-roots.pem` と `trust.json` の版・ハッシュを同じ変更で更新する。固定イメージで署名・経路・否定側と本番 / staging の信頼分離を再検証し、完成イメージと extension / Misskey の公開 trust、発行予行を確認する。staging ルートを本番へ足して通すことはしない。

## 7. Misskey の DB 移行と通知 import

1. 移行・import の前に、ECS 更新・rollback 中の書き込み停止と再開の条件を決める。migration の起動と ALB のヘルスチェックは維持する。メンテナンス表示を解除すると連合通信も再開し得るため、疎通確認は可能な限り SSM 経由で行う。切り替え直前の v12 DB の snapshot / dump を保持し、識別子と直近の適用済み migration を控える。先に検証用 DB で移行を予行する。import 元には `notification` テーブルが残る未移行の復元コピーを使う。移行済みの検証用 DB しか残っていない場合は旧 snapshot から復元し直す。
2. 新しい Misskey タスクの起動前に、同じイメージで `npm run migrate` を 1 プロセスだけ実行する。`MISSKEY_CONFIG_YML` で移行専用の設定を渡し、対象 DB のホストを実行前に確認する。長時間の DDL に備えて移行接続だけ `db.extra.statement_timeout: "0"` とし、本番アプリの `statement_timeout: 60000` は維持する。時間超過や失敗時はトランザクションの ROLLBACK、`migrations` と対象 DDL の状態を確認してから再試行する。
3. 最終 migration の記録、COMMIT、終了コード 0 を確認し、Misskey main の Change Set を適用する。新タスクの安定後、§6 の疎通確認と実際のテスト通知の保存を確認する。移行後は旧イメージだけを戻しても復旧できないため、DB 復元手順を用意しておく。
4. 未移行の復元コピーで総数、除外する `pollVote` / `groupInvited` の件数、対象件数を集計する。既存の同一キーの有無を確認する。下記のコマンドに `--dry-run` を付けて変換と件数を検証し、実 import では外す。エラーで停止した場合は失敗 ID と最後に成功した ID を照合し、通常は `--resume-after-id` に最後の成功 ID を指定する。同じキーへの再送は既読状態を含む行を上書きする。
5. 集計と import の成功・除外・失敗件数を突き合わせる。サンプルを認証付きの `GET /api/v1/notifications/<id>` で取得し、HTTP 200 と ID の一致を確認する。Misskey の `/my/notifications` で過去の通知と新規通知を確認する。通知欄を開いた状態では受信時に既読になり得るため、未読の確認は通知欄を閉じて新規通知を作って行う。既読後は再読み込みでも既読状態を確認する。

`EXTENSION_URL` には §6 の FQDN とローカル転送ポートを含む HTTPS URL を指定する。Misskey の `NOTIFICATION_EXTENSION_SECRET` と extension の `AUTH_SECRET` は同じ共有値。長時間の import には短命 JWT を順次生成する `--secret` を使う。

```bash
./miwkey-notification-importer \
  --postgres-url "$TEMP_POSTGRES_URL" \
  --extension-url "$EXTENSION_URL" \
  --secret "$NOTIFICATION_EXTENSION_SECRET" \
  --exclude-types pollVote,groupInvited
```

[importer の使い方](https://github.com/mi-24v/miwkey-notification-importer#readme)

## 8. 適用・切り替え前後の確認項目

再適用時は変更した範囲を対象に確認する。新しいホスト構成の容量や動作は、その構成で計測する。

| 時点 | 必須の確認・判断 |
| --- | --- |
| (1) 前 | AMI の実体、コンテナ別ピークと最小候補への適合、台数、Change Set の範囲と非 replace |
| (1) 後・(2) 前 | AL2023 の実登録容量、コンテナからの EC2 IMDS アクセス遮断、ECS task role 資格情報エンドポイントの正常動作（EC2 instance profile と分離）、EFS、SSM / forwarding / docker 権限、ECS / SSM agent、draining、ALB health |
| 本番発行前 | FQDN / zone ID、最小権限 token の投入、公開 DNS / 所有 TXT の後片付け、Cloudflare content の返却形式と不一致時の残置回収、staging 予行、実発行の公開 trust と Root YR / YE を含む bundle 更新手順 |
| issuer デプロイ前 | 固定 native-only vendor・配布物・production 監査の証拠、root 既存監査残件の扱い、実装レビューの承認対象と実環境の確認 |
| service / client 適用前後 | 公開 digest・匿名 pull・arm64、動的ポート、SSM 直接 CRUD、Misskey app からの alias / TLS / CRUD / 否定側、秘密を出さない実ログ |
| 日次処理有効化前 | 実際の SNS 購読、閾値・monitoringStart、CloudWatch TIME_SERIES / EPOCH 式の作成可否、監視再開と実通知時刻・SNS 到達 |
| (3) 前 | 強制更新・rollback 演習、新イメージの実 NotificationService の隔離検証、snapshot / dump の復元予行と復元手順、書き込み停止・差分・import 時期・ID 突き合わせ方針、通知損失リスクの受け入れ |
| (3) 後 | 2025 系の実通知による追加 end-to-end、import の ID 突き合わせ。後日 import は稼働中データの上書き条件を先に決める |
| 個別操作前 | JWT 初回更新の停止許容時間と実現方法。将来のキュー削除前の外部 consumer / 滞留 / Change Set |

## 9. 本番適用の記録

2026 年 11〜12 月に本番で段階適用した。時刻は JST。段階 8 の DB 移行は段階 6 の新 Misskey 起動前に実施し、通知 import は段階 7 の演習・再開後に実施した。

| 段階 | 実施結果 |
| --- | --- |
| 1. 入力確定 | [PR #12](https://github.com/mi-24v/miwkey-aws/pull/12) で Service Connect 用のホストロールの `ecs:Poll` を修正。TLS 対応イメージは下記の digest を適用 |
| 2. ホスト更新 | `miwkey-host-al2023-20261108` でホストを先行ローリング更新。入れ替え中も Misskey 2 タスク・ALB 正常 2 ターゲットを維持。12 月の疎通試験先は AL2023 ARM64 の `t4g.medium` と `c6g.large`（`ami-07a032e949b9c04f8`） |
| 3. `bootstrap` | `miwkey-extension-bootstrap-20261109` を適用。既存 Misskey は 2 タスク・ALB 正常。extension サービスと日次更新は未起動 |
| 4. 証明書発行 | 本番証明書を作成。稼働前に `AWSCURRENT` の有効期限（`2027-02-06T15:53:13Z`）と FQDN `miwkey-extension.miwpayou0808.info` の一致を確認 |
| 5. `service` | 両サービスを含む `miwkey-extension-deploy-20261212` を取り下げ、`miwkey-extension-only-deploy-20261212` で TLS イメージとホスト IAM を適用。extension の 2 タスクが別ホストで稼働。SSM 直接の HTTPS 204、認証付き作成・一覧・取得・更新・削除と削除後 404 を確認 |
| 6. `client` | `miwkey-upgrade-20261212` は ECS deployment circuit breaker でロールバック。単独 DB 移行後、`miwkey-upgrade-20261212-after-migration` を適用し、12/12 22:23:48 に更新完了。別々のホストに配置された Misskey `web` 2 タスク（タスク定義 `:21`）の両方から HTTPS 204、平文 HTTP・SAN 不一致の拒否、認証付き CRUD・削除後 404 を確認。メンテナンス表示中、実際のテスト通知も extension に保存された |
| 7. `scheduled` | SNS 直送とアラーム通知、強制発行と全タスクへの反映、旧版への復帰、日次処理の再開を確認。下記に結果を記録 |
| 8. DB 移行・通知 import | 検証用復元 DB と本番の DB 移行で COMMIT を確認。未移行の復元 DB から対象全件を import し、ID 指定取得と Misskey の画面表示を確認 |

12/12 の事前計測では、当時の `c6g.large`・`c7g.large` に両サービスを 1 タスクずつ載せた状態で、各ホストの ECS 予約余力は CPU 512 units・メモリ 1,175 MiB だった。ローリング更新中は同一サービスのタスクを別ホストへ置くため、退役前の追加配置枠も確認した。
ブラウザの新規ログインは reCAPTCHA のキー移行を要求する HTTP 400 で失敗した。画面確認には復活した既存 HTTPS セッションを使用した。

### 適用イメージ

- Extension のタスク定義 `:2` の `extensionprops.json` 用参照は `ghcr.io/mi-24v/miwkey-extension@sha256:3223135832048406486d5095790785205e4f802118c343664517786510bd3d38`。これは TLS 版 `sha-cc496d1` の OCI index。ARM64 manifest は `sha256:2f66058d281c6e1a873f186bec3d1564de059d57bd85720736608ad4924e3bc1`。[公開パッケージ](https://github.com/mi-24v/miwkey-extension/pkgs/container/miwkey-extension/1674406942?tag=sha-cc496d1)
- Misskey の web と migration は `ghcr.io/mi-24v/misskey@sha256:cb63ef140ffca4529b56063b79b3dcd7e9dfb53909c2f8409a611edf513a761e`。[ビルド実行](https://github.com/mi-24v/misskey/actions/runs/44724571287)

### 日次更新・監視・復帰

| 操作 | 確認結果 |
| --- | --- |
| 有効化・通知 | `tls-rotation-schedule` の初回適用は Scheduler の秒精度 `StartDate` が拒否されロールバック。ミリ秒付きに直して 12/12 23:59 に適用完了。MissingTelemetry の作成、スタック管理の SNS 購読 1 件、SNS 直送のメール受信を確認。12/13 00:15 に `SetAlarmState` で IssueFailure のアクションとメール受信を確認 |
| 強制更新 | 初回 invoke は `CodeArtifactUserPendingException` で実行前に拒否された。Lambda が Active に戻ってから 1 回再実行。新版（期限 `2027-03-12T14:20:23Z`）を昇格し、00:24 に PRIMARY が COMPLETED、全 2 タスクの VersionId・fingerprint・notAfter が一致。公開 resolver に challenge TXT の残置なし |
| 旧版に復帰 | `tls-rotation-schedule-revert-test` を適用。Schedule 停止後 1020 秒待ち、鍵・SAN・公開 trust・期限を検証した旧版を `AWSCURRENT` に戻し、ECS を 1 回再デプロイ。00:58 に PRIMARY が COMPLETED、全 2 タスクが旧版と一致 |
| 日次処理を再開 | `tls-rotation-schedule-after-stage7` を未来の開始時刻で作り直して適用。開始時刻は 12/13 01:30（`2026-12-12T16:30:00.000Z`）。01:30:28 に初回自動実行が起動し、`AsyncEventsReceived=1`、`Heartbeat=1`、`Errors=0`、状態 `completed`、保留なし、全 2 タスクと現行版の一致を確認 |

### DB 移行・通知 import

- 最初の移行は `note.fileIds` の GIN index 作成で statement timeout。ROLLBACK 後は新 GIN index と新規 migration 記録がなく、旧 index が残っていることを確認した。
- 検証用復元 DB `miwkey-2026-12-12-v12-before-upgrade-test` では、`poll.noteId` の外部キー検証で statement timeout（15:59.35）。移行専用設定でタイムアウトを無効にして再試行し、`AddChannelMuting1761569941833` まで COMMIT（34:58.90）。本番も同じ方法で COMMIT（9:51.49）。時刻はそれぞれコマンド全体の経過時間。
- import 元は snapshot `miwkey-2026-12-12-v12-before-upgrade` を復元した未移行 DB `miwkey-2026-12-12-v12`。同一キーの既存通知がないことを確認して実行。元の `notification` は 61,695 件、除外 524 件、対象 61,171 件。import は成功 61,171・除外 524・失敗 0（24:24.75）。最後の成功 ID は `aunush1ee1`、最後の除外 ID は `asfi1eehu3`。受け入れ確認時点では元 snapshot と未移行の復元 DB はともに `available`。
- Extension への直接転送から ID 指定 GET を行い、HTTP 200 と `aunush1ee1` の一致を確認。Misskey の画面で過去の通知と新規通知を確認した。通知欄を開いていたときに新着が既読になり、再読み込み後も保持された。元 DB の既読状態は全件比較していない。

確認範囲には、MissingTelemetry の自然発火、初回発行時の staging ログ・TXT 削除の独立照合は含まれない。

### EC2 IMDS と ECS タスクロール

本番の ECS ホスト 3 台で、ホスト自身の IMDSv2 トークン発行は HTTP 200。各コンテナのネットワーク名前空間では IMDSv2 のトークン発行と ECS タスクロールの資格情報エンドポイントを個別に試験した。応答本文は破棄した。

Misskey `web` と extension `app` を各 2 コンテナ確認した。初回試験では 3 コンテナがタイムアウト（HTTP 000 / curl 28）し、Misskey `web` の 1 コンテナからは HTTP 200 が返った。ECS タスクロールの資格情報エンドポイントは全 4 コンテナで HTTP 200 だった。

3 台とも同じ AMI と起動テンプレートのバージョンを使用し、IMDSv2 必須、応答のホップ制限は 2、IPv6 IMDS は無効だった。

HTTP 200 が再現したホストでは、`FORWARD` の `docker0` からの転送を許可するルールが IMDS 宛ての `DROP` より先にあり、試験前後で `DROP` のカウンタは 0 のままだった。比較した別のホストでは `DROP` が `FORWARD` の先頭にあり、コンテナからの試験はタイムアウトした。

IMDS に到達できたホストの `DOCKER-USER` の先頭に、Docker bridge から `169.254.169.254/32` への転送を遮断するルールを追加した。再試験ではコンテナの IMDSv2 がタイムアウト（HTTP 000 / curl 28）し、ホストの IMDSv2 と同コンテナの ECS タスクロールはともに HTTP 200 だった。恒久対応と、Docker 再起動後および ASG の新規ホストでの再試験が残る。 [AWS の ECS タスクロール設定](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html#task-iam-roles-configure)

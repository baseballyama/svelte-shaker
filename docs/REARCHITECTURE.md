# 再設計：予行ビルド方式（Capture → Analyze → Apply）

> 状態：§9 の手順 1〜7（予行ビルド、Rust への一本化、lint）は**実装済み**。残るのは手順 8 の型付き AST 化。
> 検証環境：vite 8.4.6（rolldown 1.6.0）/ @sveltejs/kit 3.7.0 と 2.70.4 / svelte 5.63.0、および本リポジトリの lockfile（vite 8.3.5）。

## 1. 結論

1. **作り直す理由は正しい。** ディスク上のファイルを自前でたどる現方式は、実際に出荷コードを壊す（§2）。
2. **グラフの取得は、ユーザーの Vite 自身を 2 回走らせて行う。** 1 回目（予行）で全プラグイン適用後の
   モジュールグラフを記録し、解析後、2 回目（本番）で slim 化したソースを差し込む。
3. **rolldown は自前バイナリに組み込まない。** ユーザーの JS プラグインと Vite の内蔵プラグインを動かせない（§3）。
4. **解析と変換は Rust に一本化する。** TS エンジンは廃止し、JS に残すのは Vite のフックだけにする。
5. **本番ビルドで予行との一致を検査する。** 前提が崩れたら、壊れた出力を出さずにビルドを失敗させる（§4.4）。
6. **予行で得たグラフはファイルに残し、ESLint もそれを読む。** lint 専用のクロールは持たない（§7）。

## 2. ファイル走査方式の穴

「`Widget` に `p={true}` を渡す箇所が、クロールから見えない場所にある」最小アプリを `vite build` した結果。

| ケース | 0.18.2 | 予行ビルド方式 |
| --- | --- | --- |
| `.svx` など `.svelte` 以外の拡張子 | **壊れる** | 健全 |
| 他プラグインの `transform` が呼び出しを挿入 | **壊れる** | 健全 |
| `svelte.preprocess` が呼び出しを挿入 | **壊れる** | 健全 |
| `node_modules` 内の `.js` が `mount()` | **壊れる** | 健全 |
| `import.meta.glob` 経由の `mount()` | **壊れる** | 健全 |
| 仮想 `.js` モジュールが `mount()` | **壊れる** | 健全 |
| プラグインが相対 import を別ファイルへ解決 | **壊れる** | 健全 |
| `node_modules` の barrel から import し、値として使用 | **壊れる** | 健全 |
| 仮想アイコンコンポーネント（`~icons/*`） | 全体の shake を中止 | 畳める |
| アプリ内 barrel 経由の利用 | 畳めない | 畳める |

「壊れる」は、必要な `{#if p}` の中身が警告なしに消えることを指す。いずれも `tests/call-graph.test.ts` で固定した。

このほかに `<svelte:self>`、`<script module>` での import、re-export された名前空間のメンバー
（`import { Dialog }` の `<Dialog.Root/>`）、コンポーネント内の `import.meta.glob`、特殊化したコンポーネントの
CSS の消失も見つかり、同じテストで塞いだ。

## 3. rolldown を組み込まない理由

| 論点 | 事実 |
| --- | --- |
| JS プラグイン | Rust へ橋渡しする層は `rolldown_binding` にあり、`publish = false`。crates.io の `rolldown` だけでは動かせず、再実装が要る |
| Vite の内蔵プラグイン | `import.meta.glob` や alias などは Rust 実装で、対応する crate の大半が未公開。JS から個別に呼び出せないものも多い |
| サポート | rolldown の公式方針で、crate は semver 対象外、ドキュメントなし、Rust 利用者固有の issue は close |
| oxc の版 | rolldown は 0.164、作り直し後の rsvelte は 0.163、現エンジンは 0.149。AST 型は共有できない |
| サイズ | darwin-arm64 で rolldown binding が 23.1 MB、現エンジンが 6.4 MB |

rolldown_binding を版ごとに fork して追従すれば原理的には可能だが、Vite の更新のたびに追従が必要になる。

組み込みで得られる唯一の利点は、slim 化したモジュールだけを再処理する部分リビルドで、2 回目の transform を
省けること。JS API に本番ビルド用の同等機能はない。将来公開されれば `Apply` だけを差し替えられる。

**1 回のビルドで済ませることもできない。** グラフ全体が判明した後に transform 結果を差し替えるフックは、
rolldown の JS プラグインにも Rust プラグインにもない。

## 4. アーキテクチャ

```
┌ JS Shell（Vite プラグイン。薄く保つ）─────────────────────────────┐
│ Capture : 子プロセスで Vite を予行 → graph.json（CapturedGraph）    │
│ Apply   : 本番ビルドで slim 済みソースと variant を返す             │
│ Verify  : 本番グラフを予行グラフと照合                             │
└──────────┬────────────────────────────────────▲────────────────┘
   CapturedGraph（文字列と解決済み辺）          ShakePlan（文字列）
┌──────────▼────────────────────────────────────┴────────────────┐
│ Rust Engine（oxc + rsvelte。IO なし）                             │
│ link → facts → fixpoint → transform → mono                       │
└────────────────────────────────────────────────────────────────┘
```

境界を通るのは文字列だけなので、エンジンの oxc は Vite 側の oxc と版をそろえなくてよい。

### 4.1 Capture

データの形は `src/graph.ts` を正とする。JS モジュールはコードを持ち回らず、import・re-export・値としての利用を
抜き出した facts とハッシュだけを記録する。

- **`.svelte` のソースは `vite-plugin-svelte:compile` の直前で取る。** preprocess や他プラグインの変換を反映し、
  かつコンパイル前である唯一の地点。`enforce` なしのプラグインを svelte プラグインより前に置く。間に別の
  transform が挟まっていないかは `configResolved` で検査する。
- **コンポーネントかどうかは拡張子で決めない。** vite-plugin-svelte の `extensions` に従う。
- **解決先は `this.resolve` で取る。** `getModuleInfo().importedIds` は重複除去済みで、specifier と対応付けられない。
  取得結果は `importedIds` と突き合わせる。
- **`live` は予行の `generateBundle` で取る**（`chunk.modules[id].renderedLength > 0`）。barrel が読み込んだだけの
  未使用コンポーネントを数えずに済む。bits-ui を使う Kit アプリでは対象が 237 個から 20 個に減り、
  「未使用の兄弟コンポーネントだけが `p` を渡す」ケースは `live` がある場合だけ畳めた。
- **解析できないものは `facts: null` として記録する。** そのモジュールが import するものはすべて escape になる。
- 最後の環境の `generateBundle` で記録を書き出し、子プロセスを終了する。安定 API だけで済む。
  rolldown の `scan()` は experimental なうえ、`live` が取れない。

### 4.2 予行の起動方法

**予行は子プロセスで行う。** 本番側の `buildApp: { order: 'pre' }` から子を起動し、子は同じ設定で
`createBuilder(…).buildApp()` を実行する。環境変数を見たプラグインは capture 状態になる。

同一プロセスで予行して例外で止める案は、Kit 3 では動くが Kit 2 では使えない。Kit 2 は「client ビルド中」という
状態をモジュールのグローバル変数に持ち、client ビルドが例外で終わると戻さないため、続く本番ビルドが壊れる。
子プロセスなら、プラグインが持つ状態は本番に影響しない。

| 経路 | 方法 | 検証 |
| --- | --- | --- |
| Kit 3 + adapter-node | 子プロセス | 成功（SSR HTML が shake なしと一致、Verify 違反 0） |
| Kit 2 + adapter-static | 子プロセス。入れ子の `vite.build()` も同じ子の中で記録される | 成功（同上） |
| 設定をシリアライズできない（プラグインを inline で渡す）場合 | 同一プロセスで各環境を予行。Kit など独自に `buildApp` を持つものは shake せず警告 | テストで固定 |

**SvelteKit は単純な事前スキャンでは扱えない。** Kit 2 / 3 とも、client ビルドの入力は SSR ビルドの出力を実行して
解析した結果から生成される。そのため Kit 自身のビルド手順をそのまま進め、client の `generateBundle` で止める。
prerender と adapter はその後なので、二重に走らない。予行の出力は、本番の冒頭で Kit 自身が消す。

実装時の注意：

- 予行スクリプトは実ファイルにする。`node --input-type=module -e` で起動すると、Kit が fork する解析プロセスに
  フラグが引き継がれて落ちる。
- SSR 出力の解析は 2 回走る。サーバーモジュールのトップレベルに副作用があれば 2 回実行される。
- 全ページが `csr = false` だと Kit は client ビルドを省く。その場合は adapter のフックを差し替えて止める。
  prerender は 2 回走る。
- **server だけ、または hydrate する client だけのビルドは shake しない。** もう一方と同じ計画を共有できず、
  hydration が壊れるためである。
- 予行が失敗したら、警告して shake せずに本番へ進む。本当のエラーなら本番でも出る。

- 特殊化したコンポーネントは、元の隣にある `Button.shaker_variant_1.svelte` というモジュールとして返す。拡張子で
  判定する他プラグインにも同じ扱いを受けさせ、scoped CSS のクラス名を variant ごとに分けるためである。

### 4.3 解析

**閉世界性。** バンドルされたコンポーネントに到達できるのは、同じグラフ内のモジュールか entry の利用者だけで
ある。したがって次の規則で、見えない利用者を手で宣言させる必要がなくなる。

| 利用のしかた | 扱い |
| --- | --- |
| `.svelte` 内の `<C …/>` | コールサイトとして集計 |
| JS の re-export、`export *` | 束縛単位で追跡。それ自体は利用とみなさない |
| JS での値としての利用（`mount(C)`、代入、引数渡し） | そのコンポーネントを escape |
| 動的 import、namespace の値利用 | 対象モジュールが export する全コンポーネントを escape |
| entry、または entry から export | escape |
| compile 後のコードにだけ現れる参照 | escape |

**全環境で 1 つの計画を作る。** コールサイトは SSR と client の和集合で集計する。環境別に shake すると、
それぞれは正しくても hydration が壊れる。SSR だけ `{#if}` を消した場合に `hydration_mismatch` が出て DOM が
作り直されることを確認した。同じ ID のソースが環境で異なる場合、そのファイルは書き換えず、両方の
コールサイトを数え、その子の prop 署名も落とさない。

fixpoint、値集合、dead-span、CSS、mono の**アルゴリズムは現行のまま**使う。変わるのは入力の作り方である。

### 4.4 Verify

本番ビルドで次を検査し、違反したら**ビルドを失敗させる**（決定済み）。警告だけで続行すると、shake が効いていない
ことに気づけないため、設定での緩和は設けない。

1. `.svelte` のソースが予行時と一致し、予行で見ていないコンポーネントが現れない（`transform`）。
2. 特殊化したコンポーネントが、元のコンポーネントにない import を持たない（`buildEnd`）。
3. 本番のグラフを link し直した結果が、環境ごとに予行の部分集合である。すなわち、出力に残るコンポーネント、
   タグとコンポーネントの対応、escape のどれも増えていない（`generateBundle`、`graphRegressions`）。

JS モジュールの内容が変わっただけでは失敗しない。ビルド時刻の埋め込みなどは正当だからである。

## 5. Rust エンジン

エンジンは rsvelte の AST を `serde_json::Value` に変換して歩いている。型付き AST への移行は手順 8 で行う。

| 部分 | 方針 |
| --- | --- |
| `link` | `CapturedGraph` から §4.3 の規則で辺と escape を作る（`engine-rs/src/link.rs`）。各モジュールの facts は、これまでどおり Capture が渡す |
| `eval` / `plan` / `dead_code` / `css` / `mono` / `reverse` / `unread` | アルゴリズムを維持。まず `Value` のまま動かし、後から型付き AST へ移す |
| `transform`（span 編集） | そのまま再利用。rsvelte の printer は可逆でないため使わない |
| 束縛・書き込み・store の解析 | rsvelte の `Resolution`（oxc の `Scoping` に基づく）への置換を検討。書き込み数、変更数、参照の span を持つ |
| 最終の妥当性検査 | 引き続き `svelte/compiler`。JS Shell が、変更したファイルだけに適用 |

新しい rsvelte は JS 式を oxc の AST で持つので、`<script>` とテンプレート内の式は、JS モジュールと同じ型で歩ける。

**配布**：prebuilt のない環境とブラウザ（playground）では、同じ crate の WASM 版を使う。`svelte-shaker` に同梱する
（[`ARCHITECTURE.md`](./ARCHITECTURE.md) §6.4）。

### 5.1 新しい rsvelte への移行

native エンジンが依存する `rsvelte_core` は、rsvelte の作り直しで廃止された（最後の版は `202af6f2aa`）。
今後の修正は届かないので、作り直し後の crate へ移す。

2026-12-27 に rsvelte `08285bec` で試作し、次を測った。

| 項目 | 結果 |
| --- | --- |
| 必要な API | 揃っている。`rsvelte_svelte_compile` の `parse`（modern AST の JSON）と `compile`、`rsvelte_svelte_semantic` の `resolve_alone`。外部の crate から git 依存として使う（crates.io には出ていない） |
| `parse` と `svelte/compiler` 5.63.0 の一致 | このリポジトリと npm のライブラリ計 1,171 ファイル（うち `export let` などの legacy 構文 748）で 1,170 が一致。残る 1 件は `importKind: "value"` の有無で、エンジンは読まない |
| 比較の条件 | `loc` とコメントを除き、正規表現と BigInt は `value` 以外で比べた。正規表現の `value` は公式が `{}`、新版が `null` になる |
| 公式が拒否するソース | rsvelte の corpus 3,042 ファイルのうち 142 を、新版は受理した。最終検査を `svelte/compiler` に残す理由になる |
| legacy コンポーネントの `compile` | 748 件すべて失敗。対象外と明記されている。`own_size` が `None` になり、特殊化を見送るだけで、出力は壊れない |
| 深い入れ子 | 330 KB の 1 ファイルで、`parse` の JSON 出力と `compile` がスタックを使い切り、**プロセスごと落ちた**（8 MB で発生、256 MB では成功）。構文木を作るだけなら 2 MB で足りる。rsvelte の [#5800](https://github.com/baseballyama/rsvelte/pull/5800) で修正済み |

rsvelte の corpus（珍しい構文を集めたもの）では、両者が受理したファイルのうち 29 件で AST が違い、別の 1 件は新版だけが
拒否した。見た範囲では `optional` の有無や抽象メソッドの型名の差だが、全件は確認していない。最終検査が `svelte/compiler` なので壊れた出力は出ないが、1 件ずつの確認は残っている。

**スタックあふれは `catch_unwind` では防げず**、利用者のビルドが理由も出さずに落ちる。エンジン自身も AST を再帰で
たどるので、同じ問題を持つ（公開済みの native 0.5.0 は、`a+a+…` を 1,000 項つなげた式で落ちる）。移行後の native は、
深さが上限を超える AST を解析エラーとして断り、上限までは収まる大きさのスタックで処理する。

特殊化の判定は `own_size` の大小で決まるので、compile の実装が変わると判定も変わり得る。TS エンジンは旧版の
`@rsvelte/compiler` を使っていたため、**移行は TS エンジンの削除と同じリリースで出す**（§9）。

移すのは `ShakeSession` だけでよい。`scan`、`scanProfile`、`scanViaValue`、`ScanDaemon`、`parseFiles`、`irComponentTags`
は製品コードから呼ばれず、テストしか使わないので、`typed_scan.rs` ごと削除した。

移行後、fixture・example・e2e の全件で、native の出力は特殊化の判定も含めて TS エンジンと byte 一致のままだった。
TS エンジンを消す前に全テストの入力で比べた結果も同じで、違いは `1e999` を含むコンポーネントだけだった。TS エンジンは
`(1/0)` に畳み、Rust エンジンはそのまま残す。
バイナリは darwin-arm64 で 6.4 MB から 3.8 MB になった。

### 5.2 WASM 版

2026-12-28 に、同じ crate を `wasm32-unknown-unknown` 向けに試作して測った。対象は §5.1 と同じ 1,171 ファイルで、
辺と特殊化はなし。どのエンジンも出力は同じだった。別の作業で負荷の高いマシンなので、時間は目安である。

| エンジン | 時間 | メモリ |
| --- | --- | --- |
| JS（`svelte/compiler`） | 6〜7 秒 | 0.33 GB |
| native | 約 0.8 秒 | 0.50 GB |
| WASM | 7〜8 秒 | 0.34 GB（線形メモリ） |

- 当初は native が 1.9 GB、WASM が 68 秒と 1.2 GB を使った。AST を `Value` で持ち、それを何度も複製していたためである。
  エンジンが読まない `loc` / `name_loc` を読み込み時に捨て、AST を借用だけで扱うようにして解消した。
- 大きさは `wasm-opt -Oz` 後で 3.7 MB（gzip 1.5 MB）。不要になる `@rsvelte/compiler` は 19 MB ある。
- スタックを使い切ると、WASM では捕捉できる `RangeError` になり、プロセスは落ちない。上限の 1,000 段より浅くても
  起きる（`<div>` の入れ子では 300 段は処理でき、900 段で発生した）。
- WASM では panic を `catch_unwind` で受けられず、呼び出し全体が失敗する。プラグインは警告して shake せずに
  ビルドを続ける。

native と WASM は同じ crate（`engine-scan-native`）から作り、入口だけを分ける（`napi_api.rs`、`wasm_api.rs`）。JS 側の
入口は `src/wasm-engine.ts` で、環境に依存しない。テストは両方で実行する。

## 6. 公開 API

| 0.18 まで | 現在 |
| --- | --- |
| `entries` / `exclude` / `devOnly` | 廃止。グラフが範囲を決める |
| `preserve` | 維持。escape は自動で決まるので、問題の切り分け用 |
| `engine` / `parser` | 廃止。エンジンは 1 つ |
| `dev` | 廃止（決定済み）。dev には全体グラフがない |
| `monomorphize` / `verbose` | 維持 |
| `svelteShaker(entries, resolve, readFile)` | `shake(graph, options)` に統一 |
| `svelte-shaker/node`（FS 走査） | 廃止。`svelte-shaker/lint` と `svelte-shaker capture` を新設（§7） |

廃止したオプションは、移行方法を示して throw する。

`shake` が受け取るのは、モジュールの id、ソース、import の解決先だけである（`src/shake.ts`）。facts は内部で作る。
解決先の書き漏らしは throw する。

外部の利用者として、Bun 製フレームワーク [mochi](https://github.com/khromov/mochi) が `svelteShaker` と
`svelte-shaker/node` を直接使っている。Bun のグラフから `shake` の入力を組み立てれば移行できる。公開前に連絡し、
必要な項目が足りるかを確認する。

## 7. ESLint 連携

対象は `svelte/no-useless-props`（「どこからも渡されない prop」を報告するルール）。eslint-plugin-svelte への追加 PR
（[#1557](https://github.com/sveltejs/eslint-plugin-svelte/pull/1557)）は一度 close されており、公開済みルールとの互換は
考えなくてよい。

**方針**：lint は自分でグラフを作らず、予行が残したグラフのファイル（`cacheDir/svelte-shaker/graph.json`）を読む。
shake と lint が同じ事実を見るので、判定が食い違わない。入口は `unpassedProps(filename, source)`（`src/lint.ts`）で、
prop 名の配列か、グラフがなければ `null` を返す。

```
vite build ───────────┐
                      ├→ graph.json ─→ svelte-shaker/lint ─→ ESLint ルール（同期）
svelte-shaker capture ┘                      ▲
   （予行だけを行う CLI）          編集中のテキスト、更新されたファイル
```

| 実験（`p` を渡す箇所を隠した §2 のケース） | FS 走査（0.18） | グラフ利用 |
| --- | --- | --- |
| 必要な prop を「不要」と誤報 | 7 件中 6 件 | 0 件 |
| 本当に不要な prop を報告（2 件） | 2 件 | 2 件 |

Kit 2 アプリの記録でも、アプリ内の未使用 prop だけを正しく報告した。

### 7.1 グラフが古い場合

誤報を出さないことを優先し、判断できなければ黙る。

| 状況 | 扱い |
| --- | --- |
| 記録済みファイルが変わった | そのファイルだけ読み直し、解決先は記録を使う |
| 変換を受けるファイル（ディスク上と記録が異なる）が変わった | 記録時と現在のコールサイトを両方数える |
| 新しい import 先、追加された `.svelte` ファイル | 相対パスと、記録済みの解決先だけをたどって読む |
| たどれない import（未知の alias、`import.meta.glob`、変数の `import()`）、読めない構文 | 直るか次の capture まで何も報告しない |
| グラフがない | `null` を返す。ルールが `svelte-shaker capture` の実行を案内する |

グラフにはアプリ自身のファイルのハッシュも保存し、変わったかどうかの判定に使う。`node_modules` は対象外なので、
依存を更新したら capture し直す。これらの挙動は `tests/lint.test.ts` で固定した。

### 7.2 利用者から見た動き

- **CI**：`svelte-shaker capture && eslint .`。ビルド後に lint する構成なら capture は不要。
- **エディタ**：最後に取ったグラフと編集中のテキストで判定する。ビルドは起動しない。型情報を使う lint が
  `svelte-kit sync` を前提にするのと同じ位置づけ。
- **速度**：1 つのプロセスで結果を使い回し、ファイルの変更を調べるのは 1 秒に 1 回までにする。
- lint では `live` を使わず、記録した全コールサイトを数える。使用中と数えすぎる側に倒れ、誤報にならない。

## 8. 既存テストの扱い

宣言数 389（ループ展開後は約 560）。分類は本文を読んだうえでの判断で、全件の移植実験はしていない。

| 分類 | 数 | 扱い |
| --- | ---: | --- |
| A：ソース → 出力の black-box | 141 | そのまま使う。`svelteShaker(entry, resolve, readFile)` と同じ形のテスト用アダプタが `CapturedGraph` を組み立てる |
| B：Vite プラグイン経由 | 28 | 維持。`entries` 指定だけ外す |
| C：TS 内部関数を直接検査 | 113 | 多くは `analyze()` の plan を見る。Rust から plan を JSON で出せば検査を維持できる。`evaluate` などは Rust の単体テストへ |
| D：なくなる挙動 | 107 | TS と native の一致、FS 走査、parser 選択、dev。一致テストの入力は golden に転用 |

- 30 個の golden fixture と差分 SSR オラクル（`tests/diff.ts`）はエンジンに依存しないので、そのまま残す。
- §2 の表と hydration の実験を回帰テストに加える。
- TS エンジンは移行中の比較対象として残し、全テストで一致を確かめてから消した。

## 9. 移行手順

各段階で既存テストを通す。4〜6 を除き、単独で出荷できる状態を保つ。

1. **穴の固定**：§2 のケースをテストとして追加する。**実装済み**。
2. **Capture と Verify**：JS Shell を差し替え、記録したグラフを**現エンジン**へ渡す。穴はここで塞がる。
   **実装済み**。Kit 2 / 3 の実アプリでは手元で確認した。CI では Kit 2 をビルドする。
3. **rsvelte のスタックあふれの修正**（§5.1）。**実装済み**。
4. **native の rsvelte 移行**：使われていない API を削除し、`ShakeSession` の `parse` と `own_size` を差し替える。
   golden fixture は byte 一致、特殊化の判定が変わる fixture は 1 件ずつ理由を確認する。**実装済み**。
   **単独では公開しない**。
5. **`link` の Rust 化**：barrel 追跡と escape 判定、Verify のグラフ比較を移し、`CapturedGraph` を受ける API にする。
   **実装済み**。TS 版と同じテストを通し、ランダムなグラフ 900 件でも結果が一致した。
6. **TS エンジンの削除**：同じ crate の WASM 版を fallback と playground に使い、C のテストを移し、旧オプションと
   `@rsvelte/compiler` への依存を廃止する。**実装済み**。4〜7 をまとめて公開する。
7. **lint**：`svelte-shaker capture` と `svelte-shaker/lint` を追加し、`svelte-shaker/node` を廃止する。**実装済み**。
8. **型付き AST 化と高速化**：`Value` をやめる。出力は byte 一致で検証する。

健全性の問題は 2 で解決し、Rust への一本化（3〜6）や lint（7）を待たずに出荷できる。

## 10. 費用とリスク

| 項目 | 内容 | 対応 |
| --- | --- | --- |
| ビルド時間 | Kit の小アプリで CPU 時間が 8.8 秒から 15.6 秒（約 1.8 倍）。高負荷のマシンで、同一プロセス版を 1 回測定。子プロセス版は設定の読み直し分が加わる | Svelte の compile 結果を、ソースが不変のファイルについて本番で再利用（効果は未測定） |
| プラグインの再実行 | 設定と全プラグインが別プロセスでもう一度動く。外部 API を呼ぶ、ファイルを生成するなどの副作用は 2 回起きる | 環境変数で予行中と判別できるようにし、文書化する |
| 予行の停止位置 | 全環境を記録し終えた時点は、フレームワークごとに異なる | Kit 2 / 3 は明示対応。未知のものは、予行していない環境が現れたら失敗させる |
| SSR と client を別コマンドでビルドする構成 | 和集合を作れない | shake せず警告し、`vite build --app` を案内する |
| service worker / web worker | 別のグラフとしてビルドされる | shake せず素通し |
| `--watch` | グラフが変わり続ける | shake せず警告する |

## 11. 決定事項

1. Verify 違反時は**ビルドを失敗させる**。
2. `dev` オプションは**廃止**する。
3. **SvelteKit 2 も対象**にする（検証済み、§4.2）。
4. **ESLint 連携は維持**する。FS 走査はやめ、予行のグラフを読む形にする（§7）。

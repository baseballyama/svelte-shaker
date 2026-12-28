# svelte-shaker アーキテクチャ設計

> Svelte コンポーネントを「コンパイル前のソース段階」で部分評価し、未使用 props に紐づく
> dead code をツリーシェイクしてから Svelte コンパイラへ渡す Vite プラグイン。
> いわば **「Svelte 版 Rollup tree-shaking」**。

中核のエンジンは Rust で書かれ、[rsvelte](https://github.com/baseballyama/rsvelte)（OXC 上の Svelte5 コンパイラ移植）で
Svelte を読む。本書は最適化と健全性の考え方を扱う。グラフの取得、照合、lint は
[`REARCHITECTURE.md`](./REARCHITECTURE.md) を参照。

> **スコープ（決定済み）**：**Svelte5 runes 専用**（`$props()` / `$derived` / `$effect`）。
> **未使用・定数畳み済み prop は署名から落とす（攻め）**を既定とする。詳細は §12。

---

## 1. なぜこれが必要で、なぜコンパイル後では不可能なのか

### 1.1 解きたい問題

デザインシステム／UI ライブラリのコンポーネントは props が非常に多い（`Button` に
`variant / size / loading / icon / iconPosition / fullWidth / rounded / as / href ...`）。
しかし個々のアプリは、その一部しか使わない。使われない props に紐づくコード
（テンプレート分岐・クラス計算・リアクティブ文・import・CSS）は、そのアプリにとって
**実質的に dead code** だが、現状のツールチェーンでは消えずにバンドルへ残る。

```svelte
<!-- Button.svelte（ライブラリ側、30 props） -->
<script lang="ts">
  let { variant = 'primary', loading = false, icon, /* …28 more… */ } = $props();
</script>
{#if loading}<Spinner />{/if}
{#if icon}<Icon name={icon} />{/if}
<button class="btn btn-{variant}">{@render children?.()}</button>

<!-- アプリ側：loading も icon も一度も渡さない -->
<Button variant="primary">Save</Button>
```

このアプリでは `loading` / `icon` のコードは到達不能。`<Spinner>` も `<Icon>` も実際には
不要なので、それらのモジュール・CSS ごと消えてほしい。

### 1.2 なぜ Svelte コンパイル後の JS では消せないのか

Svelte コンパイラは **1 コンポーネント = 1 JS モジュール** を、全呼び出し元で共有できるよう
汎用的に出力する。生成 JS では prop の値はランタイム（`$.prop(...)` / `$$props` / getter）を
経由する間接値になり、`variant` や `loading` は **JS 上の静的定数として現れない**。

その結果：

- terser / esbuild / Rollup の DCE は `if (loading)` を `if (false)` に畳めない
  （`loading` がランタイム由来で定数と証明できない）。
- 1 モジュールは「将来どんな呼び出しでも動く」前提なので、特定アプリでの未使用 prop を
  消すのは **ホールプログラム情報を持たないコンパイラには原理的に不可能**。

→ **解決策：prop の値（default やコールサイトのリテラル）がまだソース上に見えていて、
テンプレート構造も無傷な「コンパイル前 Svelte AST」の段階で部分評価し、dead code を削ってから
コンパイラへ渡す。** これが svelte-shaker の核心。

---

## 2. 中核アイデア：ホールプログラム部分評価器

svelte-shaker は本質的に **Svelte を理解する partial evaluator（部分評価器）兼 DCE** であり、
それを **アプリ全体のコールサイト情報** で駆動する。

```
全コールサイトを走査
        │  各 <Comp prop={...}/> から「prop → 値の抽象」を集約
        ▼
コンポーネントごとの PropProfile（この prop は一度も渡されない / 常に同じ定数 / 動的…）
        │  既知の定数を default ともども prop へ代入
        ▼
定数畳み込み（script + template + CSS class）
        ▼
DCE（死んだ分岐・リアクティブ文・宣言・import・未使用 CSS を除去）
        ▼
スリム化した Svelte ソースを再生成 → 公式 Svelte コンパイラへ
```

ポイントは「prop を消す」とは結局 **「prop をその確定値で置換し、定数畳み込みして DCE する」**
だということ。一度も渡されない prop はその値が常に default なので、`export let x = false`
は `const x = false` と等価になり、下流の畳み込みが分岐を消す。

### 2.1 グラフ上の不動点（fixpoint）= カスケード削減

これは 1 コンポーネント内で閉じない。prop 削減が **子コンポーネントの呼び出しごと消す** と、
子の PropProfile が変わり、さらに削れる：

```
App が Button に icon を渡さない
  → Button 内 {#if icon} が false 畳み → <Icon> の呼び出しが消える
    → アプリ内で Icon の呼び出しが他になければ Icon モジュールごと dead（Rollup が落とす）
    → Icon が他で限定的にしか使われないなら Icon の PropProfile も縮む → さらに削減
```

よって **解析はコンポーネントグラフ上の不動点反復**になる（削れなくなるまで回す）。

### 2.2 値の抽象とジョイン束（lattice）

prop `p`（コンポーネント `C`）の、全コールサイトにわたる抽象値は以下の束のジョインで求める。
**「あるサイトで `p` を渡さない」= そのサイトでは `p` は default 値**として束に参加させる
（これが「未使用 = default で畳める」を自然に表現する鍵）。

```
                 ⊤  Unknown / Dynamic
                /   |   \         （spread不明・動的式・bind・escape のいずれか）
          Const(a) Const(b) …    （リテラル。値が割れたら multi=値集合として value-set narrowing で活用）
                \   |   /
              SingleConst（全サイトで唯一の定数）
                    │
                    ⊥  まだ呼び出しなし
```

- `⊥ ⊔ x = x`
- `Const(a) ⊔ Const(a) = Const(a)`
- `Const(a) ⊔ Const(b) (a≠b)` … `multi={a, b}`（値集合）として保持。**value-set narrowing で到達可能値集合**
  として使い、集合外の分岐・CSS を消す。monomorphization ではさらに形状別モノモーフィズに使う。
- 動的式 / 解決不能 spread / `bind:` / コンポーネントの escape は即 `⊤`。

`⊤` になった prop は削れない（=使われ得る）。`Const(v)`（default 込みで単一定数）に
収束した prop は `v` で畳める。一度も渡されない prop は「全サイトで default」= `Const(default)`。

> **フィクスチャ `basic1` の位置づけ**：`<Sub hasIcon={false}/>` が唯一の呼び出し →
> `hasIcon` は `Const(false)` に収束 → `{#if hasIcon}` を `{#if false}` に畳んで
> `<p>Icon</p>` を除去。これは後述の **constant fold** に相当する。
>
> **採用方針（決定済み）**：prop 署名まで縮める（攻め）。よって `Sub` 側は `hasIcon` を
> `$props()` から落とし、連動して `App` 側の `hasIcon={false}` 属性も除去する。
> 現行フィクスチャ `basic1/expected`（宣言を残す保守版）は、この既定に合わせて
> 更新が必要（§12-2 / §7 参照）。

---

## 3. 最適化パス（常時オンの 3 段 + オプトアウト可能な monomorphization）

攻めるほど削れるがリスク／複雑度／コードサイズが増す。そこで健全・低コストな 3 段（unused-prop
fold / constant fold / value-set narrowing）は**常時オン**にし、形状別に複製する
**monomorphization** だけを（既定 ON のまま）オプトアウト可能にする。

| パス                    | 名前                         | 何をするか                                                                                                          | モジュール数                  | 既定   |
| ----------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------ |
| **unused-prop fold**    | 未使用 prop 除去             | どのサイトからも渡されない prop を default で畳んで DCE。**`$props()` の署名からも落とす**                          | 1/コンポーネント              | ✅     |
| **constant fold**       | 全アプリ定数伝播             | 全サイトで同一リテラルに収束する prop を畳む（`basic1` がこれ）。署名から落とし、**全コールサイトの該当属性も除去** | 1/コンポーネント              | ✅     |
| **value-set narrowing** | **値集合ナローイング**       | 全サイトの到達可能値集合（例 `variant ∈ {primary, secondary}`）で、集合に無い値の分岐・CSS を除去                   | 1/コンポーネント              | ✅     |
| **monomorphization**    | コールサイト・モノモーフィズ | prop 形状ごとにコンポーネントを複製・特殊化                                                                         | N/形状（dedup・サイズガード） | ✅¹    |

- **unused-prop fold / constant fold / value-set narrowing が本命**。1 コンポーネント 1 モジュールを
  保つので安全・低コスト・コードサイズ増なし。この 3 段はスイッチを持たない（bail-safe で出力が増える
  ことは無い）。
- ¹ **monomorphization は Vite プラグインでは既定 ON**（net-win ゲートで肥大しないため。下記）。
  `monomorphize: false` で OFF にできる（ビルド時間と圧縮率のトレードオフ）。`shake(graph, options)` では既定 OFF
  （特殊化したモジュールを呼び出し側が配信する必要があるため）。

#### value-set narrowing（「使わない variant を消す」主力）

`variant` のような prop は constant fold では `Const('primary') ⊔ Const('secondary') = Dynamic` となり
「使われている」と諦めてしまう。だが実際には **到達可能な値集合 `{primary, secondary}`** が分かれば、
集合に無い値に紐づくコードは dead。よって束に **`multi`（値集合）抽象**（§2.2）を保持し、次を消す：

- 明示分岐：`{#if variant === 'danger'}` / `{:else if}` / `switch(variant)` の `danger`/`ghost`/`link` ケース
- オブジェクトマップ：`styles[variant]` の到達不能キー（他で参照されない場合）
- **CSS（shaker 独自の価値）**：`class="btn btn-{variant}"` のような文字列補間は Svelte の
  unused-CSS 刈りが中身を追えず `.btn-danger` を残す。shaker は「variant ∈ {primary,secondary} だから
  `btn-danger` は生成不能」と判定して **CSS ルールごと除去**できる。Svelte 単体では届かない領域。

健全性の鍵：値集合ナローイングは **「全コールサイトを把握済み」が前提**。1 箇所でも spread/escape/
動的式で `⊤` になると集合は「全値」に退化し、ナローイングが死ぬ。よって **§4.1 の部分 bail
（`⊤` を prop 単位に局所化して減らす）が value-set narrowing / monomorphization の効きを直接左右する前提条件**になる。
初期はコールサイトがリテラルのケースのみ対象（`variant={v}` は将来 TS の union literal 型から
集合を絞る高度化余地）。

#### monomorphization（**既定 ON**、**測定ベースの純減ゲートで「絶対に肥大させない」**）

value-set narrowing で削った後、`<Button variant="primary">` の**呼び出しごと**に `variant='primary'`
固定の複製を作り `variant==='primary'` を true 畳みして primary 以外を全消し…という素朴な monomorphization
は**最強だが形状数だけ複製が増え、しばしばバンドルを肥大させる**。ここが核心の洞察：

> **なぜ素朴な monomorphization は肥大するのか / monomorphization が本当に効くのはどこか**
>
> **value-set narrowing は既に「アプリ全体で到達不能なアーム」を消している**。だから monomorphization が
> **バンドルを縮める**のは、特殊化によって**あるモジュール全体がプログラム全体から参照されなくなる**ときだけ。
> これは **value-set narrowing の独立ナローイングでは殺せない「相関した複数 prop 条件」**で起こる。代表例：
>
> ```svelte
> <!-- Child.svelte -->
> {#if a === 1 && b === 1}<Heavy/>{/if}<p>base</p>
> ```
>
> アプリ全体で `a ∈ {0,1}`・`b ∈ {0,1}` だが、コールサイトは `<Child a={0} b={1}/>` と
> `<Child a={1} b={0}/>` だけ＝**`(1,1)` は決して起きない**。value-set narrowing は `a`・`b` を**独立に**
> narrowing するので `a && b` が両方 1 にならないことを証明できず、`<Heavy/>` を残す → Heavy はバンドルに残る。
> monomorphization は各サイトを特殊化（`a` か `b` が定数化）→ **どちらの variant でも `{#if a===1&&b===1}` が
> false に畳まれ** → `<Heavy/>` が全 variant から消える → **Heavy がプログラム全体から未参照** → バンドラが
> Heavy を丸ごと落とす。**これが monomorphization の唯一の勝ち筋**。
>
> 逆に、**モジュール消去を伴わない素の `variant ∈ {a,b}`（インラインアームのみ）は特殊化してはならない**：
> 形状ごとのモジュールに割ると共有スキャフォールドが複製されてバンドルが**増える**だけ。

そこで monomorphization は **graph-aware・測定ベースの純減（net-win）ゲート**で、**消した方がプログラム
全体のモジュール集合が縮むときだけ**子を特殊化する：

1. **ALL-SITES-OR-NOTHING（子 C 単位）**：C を特殊化するのは、プログラム全体の **生きている全コールサイト**
   （dead `{#if}` span 内・共有述語で除外）が**残らず非ベース residual（本物の variant）になる**ときだけ。
   1 つでもベースを保つ生サイトがあれば C は特殊化しない（さもないと **ベースが残ったまま variant が増える＝
   純粋な肥大**）。全サイト特殊化なら C のベースモジュールが未参照になり、バンドラが落とせる。
2. **whole-program live render グラフ**：ノード＝コンポーネントモジュール、辺 `O → X` ＝ O の residual 内の
   各生 `<X/>`（通常コンポーネントはベース residual、candidate の variant は variant ソースをパースして C の
   import マップで `<X/>` を解決）。到達ルート＝**shake entries**（Shell が全 `.svelte` を渡すため、
   他コンポーネントから render される entry は落とし、真の import グラフ根のみをルートにする）。
3. **`own_size(residual)`**：rsvelte の `compile` で client JS に
   コンパイルした長さ（per-module の byte 代理。共有 npm/.ts 依存は両シナリオで同一なので無視可）。
   メモ化。コンパイルエラーは「サイズ不能」として当該子を非特殊化（skip）。
4. **2 シナリオ測定**：candidate 子 C（dedup 済み variant 集合 `{V1..Vk}`, `k ≤ maxVariants`）について、
   - `Σ_base` ＝ entries から**ベースシナリオ**で到達するコンポーネント集合の `own_size(ベース residual)` 合計。
   - `Σ_spec` ＝ 同じ到達性だが C を variant に置換：C のサイトは Vi を render、C.base は除去、各 Vi は自分の
     生子を render。variant は `own_size(Vi)`、それ以外はベースサイズ。
   - **`Σ_spec < Σ_base * (1 - minSavings)` のときだけ C を特殊化**（厳密純減）。それ以外はベース維持。
     candidate 同士は**互いに独立**に同一ベースへ評価する（相互作用は後続。常にベース比較＋厳密純減なので
     union が肥大することはない＝健全）。判断に迷えば**特殊化しない**。

これにより **monomorphization ON のバンドルは常に value-set narrowing（既定）バンドル以下**（byte）に
なることが構成的に保証される。import は `virtual:shaker/Button?shaker_variant=<n>` 相当の仮想モジュールへ
張り替え、同形状は dedup する。**Vite プラグインでは既定 ON**（肥大しないため）。

> **実装状況（M6 + net-win ゲート / 実装済み）**：エンジン（`engine-rs/src/mono.rs`）が **コールサイトごとの特殊化
> residual・dedup マップ・測定ベースの純減ゲート**を計算する。**Vite プラグインでは既定 ON** で、
> `shaker({ monomorphize: false })` で OFF（ビルドを速くする）。環境フリーの
> `shake(graph, options)` は、特殊化したモジュールを呼び出し側が配信する必要があるので既定 OFF で、
> OFF のときは value-set narrowing 出力と**完全に byte 一致**（挙動不変）。
>
> - **健全性（構成的）**：特殊化するのは (1) **生きている**コールサイト（dead `{#if}` span 内は除外、
>   fixpoint と同一述語）かつ (2) その prop が **spread に上書きされ得ないリテラル**であるサイトのみ
>   （`afterLastSpread` かつ非 `dynamic`、§4.1 の部分 bail と同条件）。bail 済みコンポーネント
>   （escape/barrel/accessors）・shadow される prop・`{@debug}` prop・constant fold で既に畳んだ prop・
>   識別子を経ずに暗黙に読まれる prop（`$store`・`<Name/>`/`<name.X/>`・`use:`/`transition:`/`animate:`）は
>   特殊化しない。`<script module>` に import / 再 export / 型以外の文を持つ子も、複製ごとに状態が分かれるので
>   特殊化しない。`...rest` を持つ子は、frozen prop を宣言に残したまま分岐だけを畳む。residual は **unused-prop fold / constant fold / value-set narrowing と同一の監査済み
>   ボディパイプライン**（`shakeBody`）で生成し、monomorphization は fold 環境を増やすだけ。
> - **絶対に肥大しない（net-win ゲート）**：上記 1–4 の all-sites-or-nothing ＋ 測定ベース `Σ_spec < Σ_base`
>   判定。`Σ_spec` の到達性は「C の全入辺を全 variant に展開」する**健全な上界**なので、迷えば**特殊化を見送る**
>   側に倒れる（真の勝ちを逃すことはあっても、決して肥大しない）。`minSavings`（既定 0＝厳密純減のみ）を
>   `MonomorphizeOptions` に追加。上げると保守側に倒れるだけで unsound にはならない（§13.2 精度ノブ）。
> - **dedup（residual 等価）**：dedup キーは **residual ソースそのもの**。byte 一致する residual は 1
>   モジュールを共有する（§13.2「相異なる residual 数で内在的に有界」）。瓜二つコピーは構成的に生じない。
> - **CSS も連動**：frozen prop は定数化するので、その variant 内では到達不能クラスの CSS ルールがさらに
>   消える（`variant="primary"` の複製から `.btn-danger` が落ちる）。
> - **`maxVariants` cap**：相異なる residual 数の上限（コンポーネント単位、既定 8）。超過した子は**全サイトを
>   特殊化できない**＝ベースが残るので、その子は丸ごとベース維持（部分分割はしない＝常に健全）。
> - **配線（Vite Shell）**：variant は **元の子ファイルパス + `?shaker_variant=<n>` クエリ**の仮想
>   リクエストとして公開する（相対 import が無特殊化の子と同一に解決される）。Shell の `resolveId`/`load`
>   が residual を供給し、所有側ソースの該当 `<Child …>` を variant import へ張り替え、frozen 属性のみ除去
>   （`{...spread}` 等は保持）。variant の import は元の子の import の直後に置き、モジュールとスタイルシートの順序を保つ。
>   その import を特定できない（`<ns.Child/>` など）か、サイトが畳んだアームの中にあるなら、その子は特殊化しない。差分 SSR で「発生する値について観測等価」をテストで保証
>   （`tests/mono.test.ts`：相関条件で Heavy をモジュールごと消す + 純減ゲートが素のインライン variant を
>   却下する + monomorphization OFF byte 一致 + 差分 SSR 等価 + dedup + all-sites cap + bail + e2e で
>   monomorphization バンドル ≤ value-set narrowing）。

---

## 4. 健全性（soundness）と bail-out フレームワーク

最適化器が「たまに壊す」と無価値（サイレントにアプリが壊れる）。
**正しさ > 攻め**を絶対原則とし、危険な機能（poison features）に対しては最適化を見送る「bail-out」を持つ。

### 4.1 部分 bail フレームワーク（既定）

**完全 bail**（危険機能が 1 つでもあればコンポーネントの全 prop を諦め素通し）は安全だが、
実アプリは spread/rest を多用するためほとんど効かなくなる。よって既定は **部分 bail**：
**危険機能の影響を prop 単位に局所化し、影響を受けない prop の最適化は続ける**。
（部分 bail で `⊤` を減らすことは、§3 の value-set narrowing と monomorphization が効くための前提でもある。）

| poison feature                                                                                 | 影響範囲                     | 部分 bail の扱い                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **コールサイトの spread** `<Comp {...rest} a={1} b={2} />`                                     | rest が埋めうる prop         | **後勝ち順序で救う**：spread より**後ろ**に明示された prop は確定 → 救う。spread より前/同名は `⊤`。`rest` が解決可能な object literal なら key 展開して narrowing |
| **コンポーネント側が rest を読む** `let { variant, ...rest } = $props()`                       | rest に流れる「未宣言 prop」 | **明示宣言 prop（`variant`）は救う**。rest 経由で DOM 転送される未宣言 prop は削除不可                                                                             |
| **`bind:prop`（双方向）**                                                                      | その prop のみ               | その prop だけ「使用 & 動的」で `⊤`。他 prop は通常通り                                                                                                            |
| **コールサイトの非 prop 属性** `<Comp --accent="red" my:directive />`                          | その属性のみ                 | prop ではないので reverse 除去の対象外。`--*` は `$.css_props` が `<svelte-css-wrapper>` 要素を描画する**マークアップ**、未知 namespace の `ns:x` はパーサが Directive 化しない生の属性（既知 prefix のみ Directive 化）でプリプロセッサ向けマーカー。コンポーネント自体は通常どおり shake する（escape ではない） |
| **`<svelte:options accessors />` / `customElement`**                                           | コンポーネント全体           | props が公開 getter/setter・要素属性になり外部設定され得る → **完全 bail**                                                                                         |
| **escape**（`<svelte:component this={X}>` / コンポーネントを値として代入・関数渡し・配列格納） | コンポーネント全体           | 漏れた先の使われ方を追うのはポイント解析が必要で割に合わない → **完全 bail**（簡易 escape 解析で検知）                                                             |
| **DOM を直接触るコード**（`<style>` を持つコンポーネントが `classList` / `className` / `setAttribute` / `removeAttribute` / `toggleAttribute` / `dataset` を読む） | コンポーネント全体 | 属性を静的に畳むと、Svelte 自身の CSS 刈り込みが「一致しない」と判断してしまう → **完全 bail** |
| **owner が同名を別に束縛するタグ**（`{#each list as Widget}<Widget/>`） | 子コンポーネント全体 | スコープを追わないので、そのタグが別物の可能性を否定できない → 子を **完全 bail** |

- **副作用の保存**（横断原則）：値が未使用でも観測可能な副作用（`$effect` / 純粋性不明な関数呼び出し）
  を持つコードは削らない。純粋かつ未使用と証明できた場合のみ除去。
- **明示的な `undefined`**：分割代入は `undefined` に対しても既定値を使う。よって `prop={undefined}`（forward した値や
  spread の中の `undefined` も同じ）は「渡さない」と同じく既定値を値集合に加え、既定値がリテラルでなければ
  dynamic とする。`null` は既定値を起動しない。
- **束縛・書き込み・公開**：prop 名がどこかで束縛し直される（分割代入、class / 関数式の名前、`catch`、テンプレート式や
  `{const …}` の中を含む）、書き込まれる（`bind:x={v!}`、`for (v of …)` を含む）、または `export { prop }` される場合、
  その prop は畳まない。スコープは追わず、名前の一致だけで保守的に判定する。
- **`...rest` への漏れ**：畳んだ prop を `$props()` から落とすと、その値をまだ渡しているサイト（spread、書き換えられない
  位置の属性）の値が `...rest` に流れ込む。そのようなサイトがあれば、宣言は残して分岐だけを畳む。
- 補足：Svelte5 専用方針（§12-1）のため `$$props` / `$$restProps`（Svelte4）は対象外。
  Svelte5 の rest は上表「コンポーネント側が rest を読む」で扱う。

### 4.2 ライブラリ境界 — どのビルドで動かすか

未使用 prop の判定は **「このアプリの全消費者」を知って初めて成り立つ**。よって：

- svelte-shaker は **アプリ側のビルド**で動かす。`node_modules` のデザインシステムも
  「このアプリ用の入力」として特殊化する。
- ただし **ライブラリが `.svelte` ソースで配布されている**ことが前提（`svelte-package` 推奨の
  配布形態）。コンパイル済み JS を配布するライブラリは shaker の対象外（§1.2 の理由でソースが要る）。
  → ドキュメントで「shake 可能な配布形態」を明示し、対象外は静かに素通しする。

#### `.svelte` の外にある消費者と module escape

コンポーネントは `.svelte` のテンプレート以外からも使われる（`mount(Comp, { props })`、動的 `import()`、entry
など）。そこで渡される prop はエンジンに見えないため、そうしたコンポーネントは escape とみなし、
whole-component bail（§4.1 の accessors / customElement / escape と同じ経路）に合流させる。escape した
コンポーネントは **fold も unused 報告もされない**が、**自身のコールサイト（子への使用）は引き続き数える**。

この集合は、実際のビルドが作ったモジュールグラフから `link_graph`（`engine-rs/src/link.rs`）が求める。規則と、`node_modules`
や仮想モジュールを含めて漏れがないことの根拠は [`REARCHITECTURE.md`](./REARCHITECTURE.md) §4.3 を参照。
`preserve` オプションは同じ集合にユーザーが手で足すための逃げ道で、過剰指定は常に安全側に倒れる。

---

## 5. 層構造（Shell / Engine）

**環境グルー（Shell）** と **Svelte の賢さ（Engine）** を分け、間は JSON だけでつなぐ。

```
┌ Shell（TypeScript、packages/svelte-shaker/src）────────────────────────┐
│ vite.ts / rehearsal.ts / capture.ts  予行、差し替え、照合              │
│ lint.ts / cli.ts                     記録したグラフを linter に渡す    │
│ shake.ts                             Vite を使わない利用者向けの入口   │
│ facts.ts / parse.ts                  各モジュールの facts、最終検査    │
└──────────┬────────────────────────────────────▲───────────────────────┘
     ModuleGraph（JSON）                    ソースと判定（JSON）
┌──────────▼────────────────────────────────────┴───────────────────────┐
│ Engine（Rust、IO なし）                                                │
│ engine-rs           link → 解析 → 変換 → 特殊化                        │
│ engine-scan-native  rsvelte での parse / compile、napi と WASM の入口  │
└────────────────────────────────────────────────────────────────────────┘
```

- **Shell が握るもの**：Vite のフック、モジュール解決（プラグインとの互換のため JS に残す）、ファイル IO、診断の表示、
  `svelte/compiler` による出力の最終検査。
- **Engine が握るもの**：Svelte 固有の判断のすべて。ファイル、時刻、環境変数に触れない。

### 5.1 境界のデータ

| 向き | 中身 | 定義 |
| --- | --- | --- |
| Shell → Engine | モジュールグラフ。`.svelte` はソース、JS は import と利用の facts だけを持つ | `src/graph.ts`、`engine-rs/src/link.rs` |
| Engine → Shell | 変わったソース、特殊化したコピー、畳まなかった理由 | `src/engine.ts` の `Decision` |
| Engine → Shell（lint） | 定数の prop、取り得る値、誰も渡さない prop | `src/engine.ts` の `Explanation` |

AST は境界を通らない。Engine の中に留まるので、Vite や利用者の `svelte` が使うパーサと版をそろえる必要もない。

---

## 6. Vite 統合（Shell の具体設計）

### 6.1 予行ビルドと本番ビルド

ホールプログラム解析は「全コールサイトを見てから特殊化」する必要があるが、Vite はモジュールを個別に処理し、
グラフが判明した後に transform の結果を差し替えるフックはない。そこで**ユーザーのビルドを 2 回走らせる**。

```
予行  : 全プラグインを通したモジュールグラフを記録する        src/rehearsal.ts, src/capture.ts
解析  : グラフ → AnalyzeInput → plan → スリム化したソース     src/link.ts, エンジン
本番  : transform でソースを差し替え、予行と同じグラフか照合   src/vite.ts
```

設計の理由と細部は [`REARCHITECTURE.md`](./REARCHITECTURE.md) §4 を正とする。

- **順序**：shaker は vite-plugin-svelte の直前に置く。コンパイラが受け取るソースそのものを読み書きするためで、
  間に別の transform があれば `configResolved` で throw する。
- **CSS シェイク**：死んだマークアップを消せば、対応する CSS は Svelte 自身の「未使用セレクタ除去」が後段で刈る。

### 6.2 dev / HMR ポリシー — dev では原理的にやらない

shake は「その値を渡す箇所はどこにもない」という負の情報に依存する。dev はモジュールを遅延ロードするので、
まだ読まれていないファイルに新しい使用がないことを示せない。HMR の局所性とも両立しない。よって
**`vite build` でのみ動く**（`apply: 'build'`）。dev/prod の乖離は、観測挙動を変えないという健全性の保証と
差分テストで守る。

### 6.3 ソースマップ / プリプロセッサ順序 / TS

- 変換はソースの span を削除・置換するだけで、再印字しない。ただし **`shaken → original` のマップは未実装**で、
  プラグインは「マップなし」を明示する空のマップを返す。
- **TS を保持**：`<script lang="ts">` の型注釈は消さず、dead code だけ削る。
- プリプロセッサの**後**、コンパイラの**直前**で動く。プリプロセッサが足したコールサイトも数えるためである。

### 6.4 エンジンの配布

同じ crate を 2 通りにビルドする。コードが同じなので、どちらが動いても出力は変わらない。

| ビルド | 使われる場面 | 配布 |
| --- | --- | --- |
| native（napi） | prebuilt のある環境 | `svelte-shaker-engine-scan-native`（optional dependency） |
| WebAssembly | それ以外の環境とブラウザ | `svelte-shaker` に同梱（`dist/engine.wasm`） |

native は別パッケージとして公開するので、手元には世代の違うものが入り得る。出力が変わり得るため、`engine_api_version` が
一致しない native は使わず、WASM で動かす（`src/node-engine.ts`）。

### 6.5 Session

`ShakeSession` は 1 つのプログラムを保持し、JS とは小さな JSON だけをやり取りする。

1. **`load({ graph, preserved })`** — グラフを link し、全コンポーネントを並列に parse して保持する。読めないファイルは
   `unparsed` として返し、そのファイルと、それが import するものは畳まない。
2. **`shake({ mono, forceBail })`** — 解析、変換、特殊化を行う。出力を rsvelte で parse し直し、読めないものは元に戻して
   やり直す。
3. **`explain()`** — 変換せずに、prop について分かったことを返す。lint が使う。

最後に `src/engine.ts` が、変わったファイルを `svelte/compiler` で parse する。拒否されたら、そのコンポーネントを
`forceBail` に加えて全体をやり直す。呼び出し側は「子がこの prop を宣言しない」前提で書き換わっているので、
1 ファイルだけを戻すと壊れるためである。それでも収束しなければ何も変えない。

---

## 7. Engine 内部パイプライン（部分評価器の詳細）

1 コンポーネントの変換（`engine-rs/src/transform.rs`）：

```
parse（module script / instance script / template / style を AST 化）
  └ scope/semantic 構築（use-def、束縛、参照）
        │
substitute：plan.removable + plan.constFold の prop を確定値に
  └ $props() 分割代入の該当 prop を const に降格 → 署名から落とす（既定：攻め）
  └ constant fold で署名から落とした prop は、全コールサイトの該当属性も除去
       ・ただし属性式が副作用を持つ（例：value={sideEffect()}）場合は属性を残す/式を保持
       ・bail 済みの rest props 経由は対象外なので、未知 prop 流入の心配なし
        │
constant fold（script → template → CSS class）
  └ if/ternary/logical/文字列補間/class: の条件を畳む
  └ {#each empty} / {#if false} などを評価
        │
DCE（副作用・リアクティビティを尊重）
  └ 出力が未使用かつ副作用なしのリアクティブ文（$:/$derived/$effect）を除去
  └ 未使用宣言・未使用 import を除去
  └ 死んだテンプレート分岐（{#if false} ブロック、到達不能 {:else}）を除去
        │
emit：スリム化した Svelte ソース
```

これを **コンポーネント内でも不動点反復**（畳み込みが次の畳み込みを生む）。

**空白（whitespace）の健全性**：Svelte はフラグメント端の空白専用テキストを除去し、
2 つの描画ノードの**間**の空白は 1 スペースに潰して保持する（ノード種別・改行有無は
不問。`tests/whitespace-oracle.test.ts` が実測で固定）。死んだ `{#if}` チェーンの削除は
隣接空白を「間」から「端」へ変えてスペースを失わせ得るし、生き残ったアームの splice は
ブロックフラグメント端でトリムされていた空白を「間」へ持ち込んでスペースを増やし得る。
そこで transform は、スペースが失われる継ぎ目だけを `{" "}`（ExpressionTag は端でも
トリムされない）で補償し、splice 時はアーム端の空白を剥がす。`<pre>`/`<textarea>`/
`preserveWhitespace` 配下は何もトリムされないため、素の削除のままがバイト一致で正しい。

**ブロックを残す場合**：常に描画されるアームは `{#if}` を外して展開するが、次の場合は意味が変わるので残す。

- アーム直下に `{@const}` / 宣言タグ / `{#snippet}` がある（スコープが要る）、またはアームに属するローカルな
  `transition:` / `in:` / `out:` がある（再生の時機がブロックに依存する）→ `{#if true}…{/if}`。
- アームが中身を間接的に描画する（コンポーネント、`{@render}`、`<slot>`）。その中身は別の場所や別ファイルにあり、
  ローカル transition を持ち得る → 同じく `{#if true}…{/if}`。どこで描画されるかは追わず、プログラム全体で判定する：
  ローカル transition がどこにも無く、グラフ上の `.svelte` に解決できないタグも無ければ、従来どおり展開する。
  アームの中の `<svelte:component>` は、この判定によらず常に残す。
  既知の限界：コンパイル済み JS のコンポーネントを、子コンポーネントの中の `<svelte:component>` だけが描画する場合、
  そのローカル transition は見えない。
- チェーンがコンポーネントの中身として直接置かれ、消すと暗黙の `children` ごと無くなり得る → `{#if false}{/if}`。

**CSS**：クラスの供給元がマークアップだけだと言えるときにのみルールを消す。`use:` / `{@attach}` が生きた要素に
あれば、クラス集合は非有界とみなす。

**実装手段**：AST の span に対する削除と置換で行う。整形が保たれ、触っていない部分は byte 単位で変わらない。
AST からの再印字は、rsvelte の printer が可逆でないため使わない。

---

## 8. 公開 API

| 入口 | 使う人 |
| --- | --- |
| `svelte-shaker/vite` | Vite と SvelteKit |
| `svelte-shaker` の `shake(graph, options)` | Vite 以外の bundler、ブラウザ |
| `svelte-shaker/lint` の `unpassedProps`、`svelte-shaker capture` | linter のルール |

オプションの一覧と意味は `src/vite.ts` の `ShakerOptions` と [`guide.md`](./guide.md) を正とする。キー集合は閉じており、
未知のキーや廃止したキーはビルド開始時に throw する。黙って無視すると、設定したはずのものが効かないままビルドが通る
（`preserve` の綴り間違いなら、守りたかったコンポーネントが shake されて出荷される）。

解析範囲を指定するオプションはない。範囲はビルドのグラフが決める。`shake` は呼び出し側からグラフを受け取るので、
import 先の書き漏らしを見つけたら throw する。欠けた利用箇所を「ない」とみなすと、必要なコードを消すためである。

---

## 9. テスト

- **golden fixture**（`tests/fixtures/**`）：入力と出力を byte 単位で固定する。
- **差分 SSR**（`tests/diff.ts`）：shake の前後で server-render した HTML が一致することを確かめる。健全性の主な守り。
- **corpus**（`tests/corpus.test.ts`）：fixture とリポジトリ内のアプリについて、特殊化まで含めた出力を snapshot で固定し、意図しない変化を検出する。
- **グラフ**（`tests/call-graph.test.ts`、`tests/link.test.ts`）：ソースファイルからは見えない利用箇所を固定する。
- **実アプリ**（`packages/e2e`）：Vite と SvelteKit のビルドで HTML の一致を確かめる。

エンジンを使うテストは、CI で native と WASM の両方で走る（`SHAKER_TEST_ENGINE`）。

---

## 10. 検討して採らなかった方式

テンプレートを擬似 JS に変換し、Rollup の tree-shaker にかけ、マーカーを頼りに Svelte へ戻す方式を最初に試作した。
成熟した到達可能性解析を再利用できるが、次の理由で採らなかった。

- tree-shake 後の JS から Svelte ソースを復元するのが脆い（整形、`{#each}` / `{#await}` / `{#snippet}`、bind、CSS）。
- Rollup の DCE は export の到達可能性と副作用に基づく。リアクティビティや `class:` の意味論を JS に写しきれない。

---

## 11. 残っていること

- **型付き AST**：エンジンは rsvelte の AST を JSON の値に変換して歩いている。型付きのまま扱えば速くなる。
- **ソースマップ**（§6.3）。
- **特殊化の大域最適化**：いまは候補を 1 つずつ特殊化なしと比べる。候補どうしの相互作用や gzip 後のサイズは見ない
  （§13.2）。
- **値集合の高度化**：TS の union 型からの初期値、オブジェクトマップのキー除去、§13 の解析の残り。

---

## 12. 設計判断

### 決定済み

1. **対象 Svelte バージョン → Svelte5 runes 専用**。`$props()` / `$derived` / `$effect` のみ対象。
   実装・健全性解析が単純で、rsvelte（Svelte5）の Rust 経路と完全一致する。
   Svelte4（`export let` / `$:` / `$$props`）は対象外（将来の拡張余地として残すが初期はサポートしない）。
   ただし legacy `<slot>` と `$$slots` は runes コンポーネントでも合法にコンパイルされ実際に現れ得る。
   これらは `$props()` の外でスロット内容を観測するため、入力集合を unknown 扱いにして bail する（§4.1）。
2. **prop 宣言の扱い → 署名まで縮める（攻め）**。未使用／定数畳み済み prop は `$props()` から落とす。
   constant fold では連動して全コールサイトの該当属性も除去（副作用を持つ属性式は保持）。
   → 既存フィクスチャ `basic1/expected` を本既定に合わせて更新する（宣言と `hasIcon={false}` 属性を削る）。

3. **値集合ナローイング（value-set narrowing）→ 既定 ON**。「使わない variant を消す」を複製なしで実現する主力。
   束に `multi`（値集合）抽象を持たせ、到達不能な分岐・オブジェクトマップキー・CSS ルールを除去する。
4. **dev の既定 → build-only で確定**（§6.2）。dev は素通し。
5. **spread / rest / bind → 部分 bail を既定**（§4.1）。影響を prop 単位に局所化して救う。
   **accessors / customElement / escape のみ完全 bail**。

6. **値集合の上流追跡 → ヒューリスティック不要、§13 の原理的解析で確定**。「どこまで遡るか」は
   IDE による meet-over-all-valid-paths 精度で*解消*する（恣意的レベルを置かない）。
7. **monomorphization 複製の判断 → `maxVariants`/`minSavings` を廃し、§13 の原理的機構で確定**。
   変種は「相異なる residual 数」で内在的に有界、終了は WQO whistle、選択は測定コストの最適抽出。

### 未解決（要決定）

8. **§13 の理論をどこまで実装に落とすか**（フル IDE/CFA/supercompiler は重い）。
   対象が「prop＝引数・値はリテラル union」の分配的断片であることを使った*縮約版*の範囲確定。

---

## 13. 原理的アルゴリズム基盤（ヒューリスティック回避）

§3 の value-set narrowing と monomorphization は、`maxVariants`/`minSavings`/「追跡レベル」
のような恣意的ヒューリスティックを使わない。**両者は同一理論「抽象解釈に基づくポリバリアント特殊化
(polyvariant specialization by abstract interpretation)」の表裏**であり、確立アルゴリズムで形式的保証つきに解ける。

|                             | 何を決めるか                                 | 原理的機構                                                                           |
| --------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------ |
| **解析（value-set narrowing の値集合）** | 各コンテキストで*何が静的に分かるか*         | Conditional Value-Set Analysis = IDE + SCCP + CFA、TS union で seed、widening で有界 |
| **特殊化（monomorphization の複製判断）** | _どのコンテキストに固有 residual を与えるか_ | 残余等価クラスタリング + WQO whistle/一般化 + コスト最適抽出                         |

### 13.1 値集合解析（問題：上流追跡をどこまでやるか → 解消）

1 つの定まった解析として実装する。「レベル」は置かない。

- **抽象ドメイン**：有限リテラル集合（[Value-Set Analysis, Balakrishnan & Reps] の特殊形）。
  join=和集合。**widening 上界は prop の TS union literal 型の濃度から導出**（型を超える値の仮定は
  そもそも unsound なので ⊤）。マジックナンバー不要。
- **条件付き（[SCCP, Wegman & Zadeck]）**：分岐到達可能性と値伝播を相互再帰で同時に解き、
  実行不能経路の値を集合に混ぜない（`variant∈{primary,secondary}` がタイトに出る）。`⊥`/集合/`⊤` の3層格子。
- **手続き間（[IDE, Sagiv-Reps-Horwitz]）**：prop=関数引数として境界・ローカル束縛・`{#each}`/snippet 引数を
  貫き、**meet-over-all-valid-paths 精度・多項式時間**で伝播。copy/linear 断片は IDE 精度、非分配演算
  （文字列連結・算術）は健全に ⊤。→「行けるところまで正確に」行く。
- **高階 / escape**：`<svelte:component this={X}>` やコンポーネント値渡しは [k-CFA] / Andersen points-to で
  「X が取り得るコンポーネント集合」に解決し、bail せず特殊化対象にする。
- **フロンティアの seed**：解析が見通せない境界では TS union 型を型システムの MOVP として初期値に使う。
  `as`/`any`/非strict は ⊤（明示的 trust boundary）。

> 残るノブは「集合 widening 上界（型濃度から導出）」と「CFA 文脈深さ k」のみ。**いずれも単調＝
> 上げれば精密になるだけで決して unsound にならない健全性保証つき精度パラメータ**であり、
> 「正しさと無関係なサイズを当て推量で削る」ヒューリスティックとは性質が異なる。

### 13.2 特殊化の判断（問題：複製は得か → 測定 + 最適化）

- **複製数は内在的に有界（count ノブ不要）**：[Selective / Identifying Profitable Specialization,
  Dean-Chambers-Grove] と PE のメモ化（[Christensen & Glück]）に従い、**特殊化が*厳密に異なる*
  residual を生むコンテキストだけ複製し、同一 residual のコンテキストはクラスタリングして共有**。
  変種数＝「相異なる残余プログラム数」で意味的に有界（瓜二つコピーは構成的に発生しない）。
- **終了・肥大の保証**：再帰コンポーネントやカスケード特殊化の爆発は、**整礎順序(WQO)の
  homeomorphic embedding whistle + 最一般一般化(msg)**（[Leuschel]）が検知して安全に畳む。
  「N で打ち切り」を理論的に置換。
- **「複製は得か」は予測でなく測定**：候補 residual を自前 printer で実体化し**実サイズ
  （必要なら minify/gzip 後）を測定**、共有 vs 特殊化を **equality saturation / e-graph の
  コストベース最適抽出（[egg]、ILP 抽出）**で*厳密最小*に解く。`minSavings` の当て推量を、
  測れる目的関数に対する最適解へ置換。

### 13.3 実装上の縮約（現実解）

フルの supercompiler / k-CFA は重い。だが本ツールの対象は「prop＝関数引数、値はほぼリテラル union」
という*極めて素直な分配的断片*なので、理論の必要部分だけに絞れる：
\*\*有限集合 IDE + SCCP 到達可能性 + 距離 k の `svelte:component` 解決 + residual 等価クラスタリング

- embedding whistle\*\*。Rust(OXC) と相性良好（`oxc_semantic` が SSA/参照、egg 系が e-graph を提供）。

#### owner-local 定数の seed（`scriptConstEnv`）

現状の縮約実装で「境界を貫く」局所束縛の入り口はこれ：各コンポーネントは module/instance の
`<script>` トップレベル宣言から **owner-local で証明可能な単一プリミティブ定数**を
`scriptConstEnv`（local 名→リテラル）に事前計算し、**owner の fold 環境へマージ**する。これにより
`<Child {count}/>`（`count` が未書き換えの `let count = $state(0)` や `const count = 0`）が、
コールサイトのリテラルと同様に子で畳める（constant fold / value-set narrowing の両方に効く）。
`$state(<arg>)` / `$state.raw(<arg>)` はラッパを剥がして `<arg>` を評価（引数なしの `$state()` は
`undefined`）。健全性は保守的な採否で担保する：**プリミティブのみ**（object/`$state({...})` は proxy 深
変更の余地があるので除外）、**書き換えられる名前は不可**（再代入 / `++` / `bind:`。instance/template に
加え module スクリプト内書き込みも走査）、**テンプレート束縛子や入れ子スコープが同名を束ねる名前は不可**
（scope-blind なコールサイト評価が別実体を読み得る＝§4.1 shadowing と同じ論拠。ファイル全体で束縛回数が
ちょうど 1 の名前だけ許す）、**`$derived` / `$props` / 他 rune は対象外**、**`export const` は解析グラフ外
から到達可能なので除外**。`scriptConstEnv` は plan 非依存の静的事実なので不動点の外で 1 回だけ計算し、
owner が bail していても子への forwarding には使える（bail は owner 自身の prop 可観測性の話で、
owner が渡す定数の真実性は変えない）。

### 参考文献

- Selective Specialization for Object-Oriented Languages — Chambers, Dean, Grove (PLDI'95)
  <https://dl.acm.org/doi/10.1145/223428.207119>
- Identifying Profitable Specialization in Object-Oriented Languages — Dean, Chambers, Grove
  <https://www.researchgate.net/publication/2819254>
- Precise Interprocedural Dataflow Analysis (IDE) — Sagiv, Reps, Horwitz
  <https://link.springer.com/chapter/10.1007/3-540-59293-8_226>
- Constant Propagation with Conditional Branches (SCCP) — Wegman & Zadeck
  <https://www.cs.utexas.edu/~pingali/CS380C/2010/papers/p291-wegman.pdf>
- DIVINE / Value-Set Analysis — Balakrishnan & Reps
  <https://link.springer.com/chapter/10.1007/978-3-540-69738-1_1>
- Improving Homeomorphic Embedding for Online Termination — Leuschel
  <https://link.springer.com/chapter/10.1007/3-540-48958-4_11>
- Controlling Generalization and Polyvariance in Partial Deduction — Christensen & Glück
  <https://dl.acm.org/doi/pdf/10.1145/271510.271525>
- egg: Fast and Extensible Equality Saturation — Willsey et al.
  <https://dl.acm.org/doi/pdf/10.1145/3434304>

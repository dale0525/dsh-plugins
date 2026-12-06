# CI 发布失败的处置

只在 CI 发布 run 红了、或怀疑「发出去了没有」时读。

判据只能是 registry，不是 CI 日志。

> **失败的 run 可能已经发出去一部分**：发布按依赖顺序逐个包进行，任何一个包失败都会让整条
> run 红掉，但它**前面的包已经上线了**。实测 v0.5.73：子插件 `0.5.3` 发布成功、聚合包在
> `npm error code IDENTITY_TOKEN_READ_ERROR`（取 OIDC 身份令牌失败，瞬时故障）上失败，
> run 整体 success=**false**。此时**先查线上实际版本再决定动作**——
> `gh run rerun <id> --failed` 即可续跑，判重会跳过已发布的包；
> 看到红 run 就重新升版，会白白多发一个版本。

> **`gh run rerun --failed` 对「作业被超时取消」无效，改用 `gh workflow run` 续跑**：取消的 run
> 没有失败步骤，`--failed` 会直接报没有可重跑的作业。实测 v0.5.90：整个 `publish` 作业撞
> `timeout-minutes: 30` 被 `cancelled`，17 个包里只发完 7 个；`gh workflow run publish.yml
> --ref main -f dry_run=false` 起一条新 run，判重跳过已发布的 7 个、从第 8 个继续。
> 判据是 run 的 `conclusion`：`failure` 用 `--failed`，`cancelled` 用 `workflow run`。

> **`+ <pkg>@<ver>` 不是「已上线」，只是 npm 受理了请求**：`npm publish` 输出 `+ @scope/pkg@1.2.3`
> 之后，CI 会轮询 registry 直到该版本可解析，超时就以
> `@scope/pkg@1.2.3 is still not resolvable after 15 minutes` 失败，并提示
> `Usually a publish held for approval (staged)`。**这是已发布包也会撞上的情况**，与上文
> 「新包不能 staged」是两件事：staged publishing 对新包是「不支持」，对已存在的包是
> 「默认开着、需人工批准」。实测 v0.5.99：`dsh-better-reasoning-effort@0.5.7` 正常上线
> （`_npmUser` 为 GitHub Actions），而 `dsh-openviking@0.4.10` 停在 staged，聚合包因依赖
> `^0.4.10` 解析不到而整条 run 失败。
>
> **判据只能是 registry，不是 CI 日志**：`npm view <pkg> version` 与
> `curl -H 'Cache-Control: no-cache' https://registry.npmjs.org/<urlencoded-pkg>?t=<ts>`
> 里查 `versions` / `dist-tags`。`npm view <pkg>@<ver>` 报 404 即确认未上线。

> **staged 记录可能是「孤儿」：`npm stage list` 为空**≠**没有 staged 版本，此时只能跳号。**
> 别把「列表为空」当成「不是 staged」去另找原因。判据是**发布时**的报错文本，不是列表：
> ```
> npm error code E409
> 409 Conflict - PUT https://registry.npmjs.org/<pkg>
> Cannot publish over previously staged version "<ver>".
> ```
> 这句话证明 registry 侧**确实存在**该版本的 staged 记录。而实测它同时满足：
> `npm stage list <pkg>` 报 `No staged versions`、`GET /-/stage` 三页翻完 `total: 0`
> （`--json` 也是 `[]`）—— **记录存在却不出现在任何队列里，于是拿不到 stageId**：
> `DELETE /-/stage/<pkg>@<ver>` 报 `"stageId" must be a valid GUID`，没有 id 可删；
> 页面上也没有条目可批准。`gh workflow run` 续跑会撞**同一个 E409**（已实测），
> 所以它不是瞬时故障、重跑无意义。**唯一出路是跳过这个版本号**（`0.4.10` → `0.4.11`）。
> 代价为零：该版本从未落库，没有客户端解析过它。
>
> **不要因为撞到 staged 就转去手动 `npm publish`**：本规则开头「一律走 CI/CD、不跑
> `npm publish`」在这里同样成立。手动发要 OTP（本机认证走浏览器轮询，实测三次均以
> `E404 GET /-/v1/done?authId=` 收场），且**撞的是同一个 E409**——绕远路而已。
> 实测 v0.5.99：我在这一步误判成「registry 丢了版本、须手动重发」，让用户去终端操作，
> 白白耗时；正确动作是直接改版本号重走 CI（v0.5.100 一次通过）。

- **registry 404 不等于未发布**：发布后短时间内查询会命中 CDN 缓存。核验时带
  `Cache-Control: no-cache` 与时间戳查询串，并以 npm 日志的 `PUT 200` / 退出码 0 为准。

- **新包首发的成功码是 `PUT 202` + 「being processed」，不是 `PUT 200`**：npm 对全新包名返回
  `Your package is being processed and may take a few minutes to become available.`，此后
  `npm view`、`curl https://registry.npmjs.org/<scope>%2F<pkg>`、`npm view <pkg>@<ver> _npmUser`
  会**全部 404 数分钟**（实测 2026-12-06 `@logictan/dsh-cross-session@0.1.0`：09:33 发布 exit 0，
  09:38 才 GET 到 200，约 5 分钟）。**这不是失败，也不是 staged**——`npm stage list` 此时报
  `No staged versions`，别据此去跳版本号重发（首发重发会撞 `E409`/`E404` 白耗一轮）。
  正确动作：认 exit 0 + `PUT 202`，然后轮询 registry 到 200；拿到 200 再打 tag 走聚合包 CI，
  否则 CI 的 `pnpm install --frozen-lockfile` 解析不到这个新依赖。

- **上线了却装回旧版：`dsh plugin add` 会命中 pnpm 的本地元数据缓存，且 `@latest` 静默装旧版**。
  与上一条方向相反——这次是**客户端**读旧，registry 早已更新。实测 2026-11-08 发完
  `dsh-plugins-all@0.5.162` 后：`npm view` / `pnpm view` 都报 `0.5.162`，而
  `dsh plugin --profile web add @logictan/dsh-plugins-all@0.5.162` 报
  `ERR_PNPM_NO_MATCHING_VERSION ... The latest release is "0.5.161"`——同一时刻在 profile 目录里
  直接跑 `pnpm add <pkg>@0.5.162` 却成功。差别在 pnpm v11 的元数据缓存
  `~/Library/Caches/pnpm/v11/metadata/https%3A+registry.npmjs.org/<urlencoded-pkg>.jsonl`
  里的 `distTags.latest` 还停在旧版（`dsh plugin` 转发 pnpm 时复用了它）。
  危害在于**指定版本号才会报错**：`@latest` 不报错，静默装回旧版。所以刚发完版要装，
  别信 `dsh plugin ... @latest` 的「Done」——装完必须
  `node -p "require('<profile>/node_modules/<pkg>/package.json').version"` 核对落盘版本；
  装不上就先在该 profile 目录直接 `pnpm add <pkg>@<version>` 刷新缓存，再回到 `dsh plugin`。

- **`ERR_PNPM_NO_MATCHING_VERSION` 也可能是镜像站没同步，与「pnpm 缓存旧版」症状完全相同但修法不同**。
  判据只看**报错里点的是哪个 registry 域名**：报 `from https://registry.npmjs.org/` 才是客户端缓存；
  报 `from https://registry.npmmirror.com/` 是**镜像站的元数据本身就落后**，清 pnpm 缓存毫无用处。
  实测 2026-11-24：`dsh-force-rules@0.4.9` 与聚合包 `0.5.187` 于 11:28 / 11:34 UTC 由 CI 发布，官方
  registry 立刻可查，而 npmmirror 那边**聚合包已同步、子插件仍停在 0.4.8**（该版本元数据与 tarball
  均 404），于是装 `@logictan/dsh-plugins-all@latest` 时解析 `^0.4.9` 失败 —— 聚合包的新版本号已经
  可见，却因它依赖的子插件还不可见而装不上。
  修法是**唤起镜像同步**而不是等：`curl -X PUT https://registry.npmmirror.com/-/package/<urlencoded-pkg>/syncs`
  返回 `{"ok":true,"type":"sync_package"}` 即已受理，实测约 2 分钟内元数据与 tarball 都到位。
  核验三件套（缺一则可能只是元数据到了、文件没到）：

  ```bash
  curl -s "https://registry.npmmirror.com/<urlencoded-pkg>?t=$RANDOM" \
    | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(j['dist-tags'].latest,Object.keys(j.versions).length)})"
  curl -s -o /dev/null -w "%{http_code}\n" "https://registry.npmmirror.com/<pkg>/<ver>"          # 期望 200，不是 404
  curl -sL -o /dev/null -w "%{http_code} %{size_download}\n" "https://registry.npmmirror.com/<pkg>/-/<pkg>-<ver>.tgz"  # 必须 -L，否则只有 302 无字节
  ```

  另两个绕行：给命令加 `--registry https://registry.npmjs.org`，或直接装精确版本
  `@<ver>`（`@latest` 依赖 dist-tags 的新鲜度，精确版本不依赖 dist-tags，但仍要求该版本已被镜像收录）。

- **`ERR_PNPM_TARBALL_HTTP_STATUS` + tarball 404：官方 registry 上「元数据已到、文件未到」**。
  第三种「装不上」，与前两条症状也不同——报错里点的域名是 `registry.npmjs.org`，但报的不是
  `NO_MATCHING_VERSION` 而是 tarball 404：

  ```
  ERR_PNPM_TARBALL_HTTP_STATUS
  Tarball server returned HTTP 404 for https://registry.npmjs.org/
    @logictan/<pkg>/-/<pkg>-<ver>.tgz
  ```

  此时 **`npm view <pkg>@<ver> version` 与 `_npmUser` 都正常**（元数据已传播），CI 日志也是
  `is live`——因为 CI 的发布门禁只轮询 `npm view "$name@$version" version`，**不校验 tarball**，
  所以元数据先到就能让 run 转绿，而真正的包体还在传播。实测 2026-11-25：CI 日志在
  `18:02:56Z` 打出 `@logictan/dsh-verbatim-compaction@0.13.4 is live`，到 `18:08:11Z`
  该 tarball 才返回 200（滞后约 5 分钟），其间 `npm view` 一直正常、安装一直 404；
  而同批聚合包 `0.5.188` 在同一时段的 tarball 已是 200——**同一 run 内不同包的传播进度可以不一致**，
  所以「另一个包能装」不能证明这个包已就绪。

  判据只能是 tarball 本身，取 HTTP 状态而非 `npm view`：

  ```bash
  curl -sI "https://registry.npmjs.org/<pkg>/-/<pkg>-<ver>.tgz" | head -1   # 需 200，不是 404
  ```

  修法是轮询到 200 再重装，**不要**改版本号重发（该版本已正常上线，重发只会白扔一个版本号），
  也**不要**清 pnpm 缓存（与前两条不同，这次缓存里是新鲜的、错的只是 CDN 上的文件）。

- **发布时的 `PUT ... E404` 是「缺 trusted publisher」，不是缓存**：与上面那条相反 ——
  缓存只会让人**读到**旧版本，不会让**写入**被拒；且同一次 run 里其余包都正常处理。
  判据是发布者身份：`npm view <pkg>@<ver> _npmUser` 显示
  `GitHub Actions <npm-oidc-no-reply@github.com>` 才说明该包走过 CI，
  显示人名则是人工发的。实测 `dsh-stitch-designer` 1.0.0 由人工发布、从未走过 CI，
  于是 CI 首次发它时 `PUT` 被拒 —— 这是**当初漏配 trust**，不是 CDN。
  修法：用 `ask_user_question` 请用户在该包设置页补配 trusted publisher 并阻塞等待回报，然后 `gh run rerun <id> --failed` 续跑。

- **`pnpm/action-setup` 必须显式给 `version`**：本仓库没有 `packageManager` 字段，
  两者都缺时该 action 直接失败。

- **provenance 需要 `repository`**：包的 `package.json` 缺 `repository`（指向本仓库且
  `directory` 正确）时，OIDC 发布的 provenance 生成被拒。已发布的旧版本无法补，只能等下一个版本。

- **本地验证脚手架发布后要清三处，漏一处就还在读本地**：`pnpm-workspace.yaml` 的
  `overrides:` 块、`package.json` 里聚合包的 `file:` 指针、以及重装后的 `pnpm-lock.yaml`。
  判据：`grep "<仓库绝对路径>" pnpm-lock.yaml` 无输出，且包目录是真目录（非软链）、
  版本等于线上版本。只删 overrides 而不改 `package.json` 的 `file:`，聚合包仍指向本地目录。

- **`dsh plugin add` 还会往 `dsh.profile.bundles` 追加一行 —— 装聚合包时那是第 4 处要清的地方**：
  `dsh plugin --profile <p> add file:<本地包>` 同时写 `dependencies` 与 `bundles`，而聚合包的 patch
  已经带着该子插件的挂载行，于是同一 `id` 有了两个来源（机制见 `dsh-plugin-deps` 技能「换包一律先删再加，不要并存」）。
  实测 2026-10-18：装 `file:…/dsh-better-reasoning-effort` 后 `bundles` 多出该项；摘掉它、只留
  `dependencies` 里的 `file:` 指针后安装与加载都正常。

  **不摘不会硬崩，而是让该包从解析表里消失（2026-10-28 实测补全）。** 机制不是「重复 id」那条：
  `collectProfileScopePackages` 先算依赖闭包，末尾再
  `for (const layer of profile.layers) bundleLinks.delete(layer.packageName)`
  —— 出现在 `bundles` 里的包会被当成独立 layer，于是刚进闭包的它又被**自己删掉**。
  后果是 `createRuntimeResolution().entries` 里查不到该包，插件行的 `name` 无法路由，
  宿主记 `failed to import`、该行 `did not activate`，**provider 从未注册**。
  判据是解析表本身，不是日志（日志跨启动追加，旧报错会一直留在文件里）：

  ```bash
  node -e "const m=require('<宿主>/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js');
  const prof=m.loadProfile('dsh','<profile>','<宿主>/package.json','<DSH_HOME>');
  Promise.resolve(m.createRuntimeResolution({installAnchor:'<宿主>/package.json',home:'<DSH_HOME>',profile:prof}))
    .then(r=>console.log(r.entries.some(e=>e.name==='<包名>'), r.entries.length))"
  ```

  返回 `false` 即命中本条；摘掉 `bundles` 里那一项后应变成 `true`（本次 573 → 574）。

- **`Test` 步骤挂、本地全绿：测试 import 了被 gitignore 的构建产物。** `lib/` 是构建产物，
  由 `prepare`/`prepack` 生成并被各包 `.gitignore` 忽略，所以**全新 clone 与 CI 上没有它**；
  本机上它存在只是因为曾经跑过构建。测试若直接 `await import(join(root,'lib','client.js'))`，
  本地恒过、CI 必挂在 `ERR_MODULE_NOT_FOUND`（实测 v0.5.177，`packages/dsh-ssh/tests/client.test.js`，
  run 43596823729）。判据是 `gh run view <id> --log-failed | grep ERR_MODULE_NOT_FOUND`——
  该 run 的失败步骤只写 `'test failed'`，真正原因只在完整日志里。

  修法是让测试**在缺产物时自建**，而不是加 commit 或新增 CI 步骤：

  ```js
  try { await access(bundlePath); }
  catch { await promisify(execFile)(process.execPath, [join(root,'build.mjs')], { cwd: root }); }
  await import(bundlePath);
  ```

  验收必须**先删产物再跑**（`rm -rf lib && node --test tests/client.test.js`），否则又会用本机残留的
  `lib/` 假通过——这一步漏掉就等于没修。

- **`Test` 步骤挂、本地全绿：测试 import 了宿主机器的绝对路径。** 症状与上一条
  `ERR_MODULE_NOT_FOUND` 相同，但成因与修法相反——不是产物没构建，而是 import 写死了一个只在本机
  存在的路径，例如 `import X from '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-attachment-local/lib/index.js'`。
  本机从宿主全局安装解析得到，Linux runner 上整个测试文件在加载期就崩（`✖ file`、位置 `1:1`、耗时几十毫秒，
  且它的用例不计入逐条统计）。实测 v2.6.3（`packages/dsh-ux-audit/test/e2e.spec.mjs`，run 47548993495）。
  修法：把这个包声明成 devDependency（版本与同族 `@deepseek-ai/*` 对齐、精确钉住，如 `0.2.1-rc.2`），
  再按包名 import，让 runner 从 workspace 的 `node_modules` 解析——**不要**套用上一条「在测试里 build 产物」
  的修法，那个救不了缺失的包。判据同上：`gh run view <id> --log-failed | grep ERR_MODULE_NOT_FOUND`。

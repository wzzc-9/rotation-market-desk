# 轮动看盘台

React + TypeScript + ECharts 前端，Fastify + TypeScript 行情代理。

## 启动

```powershell
npm install
npm run dev
```

- 前端：http://127.0.0.1:4173
- 后端：http://127.0.0.1:3001

`npm run dev` 会先启动后端，等待 MySQL 初始化完成、后端就绪检查通过后，再启动前端，避免启动期间出现 `ECONNREFUSED 127.0.0.1:3001`。等待期间终端会显示进度，超过 3 分钟仍未就绪则停止启动前端，并提示检查 `[API]` 日志。单独运行 `npm run dev:web` 也会等待后端就绪。浏览器加载时会请求后端获取宽基轮动标的池的真实前复权日线，并重新计算 MA20、动量排名和交易信号。

## MySQL 5.7

后端使用 MySQL 作为唯一运行数据源，必须配置 `DB_*` 环境变量。项目只使用一份私密配置：复制 `.env.example` 为 `.env.local`，在其中填写服务、数据库和行情数据源配置。

```text
DB_HOST=数据库地址
DB_PORT=3306
DB_USER=数据库账号
DB_PASSWORD=数据库密码
DB_NAME=rotation_market_desk
DB_SSL=0
```

重新计算或升级表结构后可检查业务对象、领域表行数和组合完整性：

```powershell
pnpm run db:check
```

- `strategies`、`etfs`：策略与 ETF 基础对象。
- `strategy_configs`、`strategy_config_etfs`：轮动池、组合池及其 ETF 成员。
- `strategy_history_etfs`、`etf_daily_prices`：各策略可用的 ETF 清单和统一的前复权日线行情。
- `strategy_backtests`、`strategy_backtest_etfs`、`strategy_backtest_years`：近 10 年回测汇总、标的快照和年度收益。
- `strategy_year_performance`、`strategy_year_etfs`、`strategy_equity_points`、`strategy_trade_nodes`：今年表现、收益曲线和每次操作节点。
- `stock_scan_runs`、`stock_scan_results`：六类个股策略的扫描批次与结构化指标明细。
- `combination_runs`、`combination_results`、`combination_result_etfs`：组合计算批次、收益排名和组合 ETF 成员。
- `combination_run_rules`、`combination_run_periods`、`combination_run_universe`、`combination_scoring`、`combination_score_metrics`：组合规则、区间、候选池和评分参数。
- `active_combination_runs`：每个策略当前对外提供的完整组合版本；新版本全部写完后才切换。

服务使用 MySQL 作为唯一运行数据源；未配置数据库时会拒绝启动。数据库不再保存整段 JSON 文档，`app_documents` 会在结构化迁移验证成功后自动删除。行情下载、回测和组合优化仅在系统临时目录使用 JSON 作为脚本交换格式，成功后解析写入对应领域表，不会改动项目文件。组合排名接口直接查询 MySQL 关系表。

生产环境可通过 `VITE_API_BASE_URL` 指定独立后端地址。本地开发不设置该变量时继续使用 Vite 的 `/api` 代理。GitHub Pages 构建读取 GitHub Actions 变量 `API_BASE_URL`；未配置时才临时使用 Render 地址。后端默认允许 `https://wzzc-9.github.io` 跨域访问，其他前端域名可通过后端环境变量 `CORS_ORIGINS` 追加，多个地址使用英文逗号分隔。

## 自建服务器部署

GitHub Pages 必须通过 HTTPS 访问 API，因此请为服务器准备一个已解析到服务器公网 IP 的域名，例如 `api.example.com`。

1. 将仓库部署到服务器，复制 `.env.example` 为 `.env.local`，填写服务、MySQL、跨域和行情数据源配置。
2. 在服务器项目目录运行 `docker compose -f docker-compose.server.yml up -d --build`。API 仅监听本机 `127.0.0.1:3001`。
3. 将 `deploy/nginx/rotation-market-desk-api.conf` 中的 `api.example.com` 改为实际 API 域名，启用 Nginx 站点并签发 TLS 证书。该配置将组合重算的反向代理超时设为 20 分钟。
4. 在 GitHub 仓库的 **Settings > Secrets and variables > Actions > Variables** 添加 `API_BASE_URL=https://你的 API 域名`，推送到 `main` 后 GitHub Pages 会重建为请求该服务器，不再访问 Render。

部署后访问 `https://你的 API 域名/api/health` 应返回 `status: ok`。MySQL 需要允许服务器公网 IP 访问；不要将 `.env.local` 或数据库密码提交到 Git。

### 无域名部署

服务器已有其他服务占用 80 端口且暂时没有域名时，可使用 `docker-compose.server.yml` 以前后端同源方式部署在 `http://服务器公网IP:8080`。前端由 `web` 容器提供，`/api` 自动代理至 `api` 容器，因此不需要 Render、GitHub Pages 或 CORS 配置。请在云服务器安全组和本机防火墙中放行 TCP 8080。

Docker 前端默认使用相对路径（`VITE_BASE_URL=./`、`VITE_API_BASE_URL=.`），同一份构建可同时通过 `http://服务器公网IP:8080/` 和反向代理子路径 `http://服务器公网IP/rotation-market-desk/` 访问。子路径入口应将整个路径前缀转发并去除，且页面地址须以 `/` 结尾；现有入口已将 `/rotation-market-desk` 重定向到 `/rotation-market-desk/`。请勿将资源和接口路径强制设为 `/`，否则子路径页面会请求服务器根目录，误入同服务器的其他项目。

无域名地址只能使用 HTTP，不能作为 HTTPS GitHub Pages 的 API 地址；应直接访问服务器上的前端地址。将来配置域名和 TLS 后，可将前端重新切回 GitHub Pages 或继续使用服务器前端。

## 接口

- `GET /api/health`：代理健康检查
- `GET /api/strategy/rotation`：读取 30 秒缓存
- `GET /api/strategy/rotation?refresh=1`：强制重新获取上游行情
- `POST /api/strategy/rotation/symbols`：将 ETF 加入策略 1 待应用标的池
- `DELETE /api/strategy/rotation/symbols/:code`：将 ETF 移出策略 1 待应用标的池
- `PUT /api/strategy/rotation/symbols`：用指定组合替换策略 1 待应用标的池
- `POST /api/strategy/rotation/recalculate`：应用策略 1 标的池变更并重算行情、近 10 年回测和今年操作节点
- `GET /api/strategy/rotation/combinations`：分页读取策略 1 全组合回测，支持综合得分、近 10 年收益和今年收益正倒序
- `GET /api/strategy/asset-rotation`：读取全球大类资产 ETF 周度轮动结果
- `GET /api/strategy/asset-rotation/combinations`：分页读取策略 2 全组合回测，支持综合得分、近 10 年收益和今年收益正倒序
- `GET /api/strategy/asset-rotation?refresh=1`：强制刷新动态标的池并重算 20 日涨幅、MA28 和今年交易节点
- `POST /api/strategy/asset-rotation/symbols`：加入 ETF，并重算近 10 年回测和今年操作节点
- `DELETE /api/strategy/asset-rotation/symbols/:code`：移出 ETF，并重算近 10 年回测和今年操作节点
- `GET /api/strategy/dual-etf`：读取双 ETF 20 日动量轮动结果
- `GET /api/strategy/dual-etf?refresh=1`：强制刷新动态标的池并重算 20 日涨幅、MA20 和今年交易节点
- `POST /api/strategy/dual-etf/symbols`：加入 ETF，并重算近 10 年回测和今年操作节点
- `DELETE /api/strategy/dual-etf/symbols/:code`：移出 ETF，并重算近 10 年回测和今年操作节点
- `GET /api/etfs/search?q=关键词`：按名称或代码搜索沪深 ETF
- `GET /api/strategy/macd-confluence`：读取全市场 MACD（10，20，7）候选，缓存 6 小时
- `GET /api/strategy/macd-confluence?refresh=1`：强制重新扫描
- `GET /api/strategy/macd-confluence?date=YYYYMMDD`：读取指定日期的本地 MACD 快照
- `GET /api/strategy/macd-confluence/dates`：列出已保存的本地快照日期
- `GET /api/strategy/macd-kdj`：读取 MACD（12，26，9）+ KDJ（9，3，3）低位双金叉共振候选
- `GET /api/strategy/macd-kdj?date=YYYYMMDD`：读取指定日期的本地共振快照
- `GET /api/strategy/macd-kdj/dates`：列出已保存的共振快照日期
- `GET /api/strategy/kdj-turning-point`：读取 KDJ（9，3，3）低位金叉与超卖拐点候选
- `GET /api/strategy/kdj-turning-point?date=YYYYMMDD`：读取指定日期的 KDJ 拐点快照
- `GET /api/strategy/kdj-turning-point/dates`：列出已保存的 KDJ 拐点快照日期
- `GET /api/strategy/volume-signals`：读取 MA25 与量均线 5 / 60 的量价三信号候选
- `GET /api/strategy/volume-signals?date=YYYYMMDD`：读取或计算指定日期的量价三信号快照
- `GET /api/strategy/volume-signals/dates`：列出已保存的量价三信号快照日期
- `GET /api/strategy/ma5-resonance`：读取 MA5 / MA10 / MA20 多头排列下的缩量回踩共振候选
- `GET /api/strategy/ma5-resonance?date=YYYYMMDD`：读取或计算指定日期的 5 日线回踩共振快照
- `GET /api/strategy/ma5-resonance/dates`：列出已保存的 5 日线回踩共振快照日期
- `GET /api/strategy/bull-points`：读取目标交易日新出现的多空趋势“多点”
- `GET /api/strategy/bull-points?date=YYYYMMDD`：读取或计算指定日期的多点快照
- `GET /api/strategy/bull-points/dates`：列出已保存的多点快照日期

开发环境由 Vite 将 `/api` 转发至 Fastify，浏览器不会直接访问第三方行情接口。

## 数据说明

- 当前看盘数据源：腾讯证券公开行情接口
- 日线、历史行情、分时和交易日查询共用自动切换：优先依次请求 `proxy.finance.qq.com/ifzqgtimg/`、`web.ifzq.gtimg.cn` 的 HTTPS 接口，均失败后尝试腾讯同源公开 HTTP 接口 `http://proxy.finance.qq.com/ifzqgtimg/`。这可处理部分云服务器两个 HTTPS 日线入口均被腾讯防护系统拦截、返回 HTTP 501 的情况，不涉及 Tushare / Hithink 密钥。失败入口冷却 60 秒，期间优先请求可用入口；冷却结束后重试 HTTPS。行情参数和前复权口径保持一致，所有入口均失败时明确报错，不将旧排名标成已更新。
- 三个指数策略的标的池均存储在 MySQL，页面支持按名称或代码搜索、加入和移出 ETF
- 全球大类资产轮动规则：每周按 20 日涨幅排名；第 1 名且站上 MA28 买入，持仓跌出前 2 或跌破 MA28 时卖出或切换，全部不满足时空仓
- 新增两个独立日度版本：`asset-rotation-daily-top1`（只持第 1 名）与 `asset-rotation-daily`（允许持仓保持前 2 名）。每个交易日收盘检查 20 日涨幅排名与 MA28，买入仍选择第 1 名；收盘信号承接下一交易日收益，休市日跳过。
- 日度版本盘中可刷新最新报价，但交易节点和组合排名只使用已收盘行情；沿用行情结算缓冲，15:05 后才确认当日收盘数据。
- 日度版本分别从对应的周度版本复制初始轮动池和组合池，此后独立保存、增删和重新计算；首次打开时计算自己的回测及全组合排名，周度结果不作为日度结果复用。日度版本同样支持保存标的池、筛选排序、替换组合、收益曲线和交易节点。
- 新接口使用 `/api/strategy/asset-rotation-daily-top1` 与 `/api/strategy/asset-rotation-daily`，其 `/symbols`、`/recalculate`、`/combinations`、`/combinations/symbols`、`/combinations/recalculate`、`/saved-pools` 与现有周度接口操作一致。
- 全球大类资产策略的标的池、ETF 历史行情、近 10 年回测和年度操作节点均存储在 MySQL；可运行 `pnpm run history:asset:download` 更新历史，运行 `pnpm run backtest:asset` 复算
- 策略 2 全组合结果拆分存储在 `combination_runs` 与 `combination_results`；候选全集取自数据库历史行情，完整枚举 3 只以上组合；运行 `pnpm run optimize:asset` 可在临时目录重新计算并原子切换生效版本
- 宽基 20 日动量轮动策略的动态标的池、独立组合池、历史行情、回测和年度操作节点均存储在 MySQL；运行 `pnpm run optimize:rotation` 可重新计算全组合排名
- 双 ETF 20 日动量轮动规则：每日比较标的近 20 个交易日涨跌幅，只持有排名第 1 且收盘价站上 MA20 的 ETF；第 1 名变化时切换，领先 ETF 跌破 MA20 时空仓；收盘产生信号，下一交易日承接收益
- 双 ETF 策略的标的池、历史行情、近 10 年回测和年度操作节点均存储在 MySQL；可运行 `pnpm run history:dual:download` 更新历史，运行 `pnpm run backtest:dual` 复算
- 个股策略（日线扫描）可通过 `STOCK_DAILY_DATA_SOURCE` 选择 `tushare` 或 `hithink`，默认 `tushare`；Tushare 需要 `TUSHARE_TOKEN`，同花顺需要 `HITHINK_FINANCE_API_KEY`
- 同花顺模式使用官方全市场日线数据包：首次扫描下载 10 年原始日线 Parquet 到本地 `data/hithink-finance/`，后续按最近 10 个交易日增量更新；`HITHINK_DAILY_K_REFRESH_HOURS` 可调整更新间隔，默认 6 小时
- 使用 `docker-compose.server.yml` 部署时，日线缓存保存在命名卷 `hithink-data`，重建 API 容器不会重新下载完整数据包
- Hithink 的全市场数据包为原始日线，和现有 Tushare 扫描口径一致；成交量单位不同，但本项目只比较量比，计算结果不受单位影响
- ETF 轮动、实时价格和分时图继续使用原有腾讯证券公开行情，不受个股日线数据源切换影响
- 收盘后自动计算默认在北京时间 `15:15` 执行，可通过 `AUTO_CALCULATION_ENABLED` 和 `AUTO_CALCULATION_TIME` 调整；周末、交易所休市日自动跳过
- 个股策略、宽基 ETF、行业 ETF 和双 ETF 在每个交易日顺序计算；全球大类资产 ETF 轮动及只持第 1 名版本仅在周五收盘后计算
- 两个新增的全球大类资产日度轮动版本也加入每日收盘任务，继续按交易日顺序执行。

- 自动任务的最近运行状态可通过 `GET /api/automation/after-close` 查询；状态和每项计算结果保存在 MySQL，服务重启后会补跑当日未完成项目
- MACD 系列策略快照存储在 MySQL；指定历史交易日记录不存在时自动计算并保存
- 量价三信号、5 日线回踩共振和多空趋势多点快照均存储在 MySQL
- 快照日期始终使用实际交易日；周末或节假日访问时自动读取上一个交易日，不生成非交易日 JSON
- 价格类型：前复权日线
- 信号时点：收盘后
- 历史回测：本地保存的 2015—2025 年前复权数据

日度轮动的离线验证（使用合成行情、内存存储，不连接 `.env.local` 中的数据库）：

```powershell
node --import tsx --test server/asset-rotation.test.ts
node --import tsx --experimental-test-module-mocks --test server/daily-asset-routes.test.ts server/daily-asset-scheduler.test.ts
```

公开网页行情接口可能限流或调整。正式交易应更换为具备授权和稳定服务协议的行情供应商。

# VowDiff 相册审阅

VowDiff 用于婚纱照原图、初修和精修的对照审阅。[打开 VowDiff](https://web-j.escnsoft.com/vowdiff/#/)。

## 使用

- **访问**　顾客和修图师用各自的访问密码进入。可在页面片段中使用 `#/?pwd=<访问密码>` 直接登录，页面会随即清理片段里的密码。同一浏览器记住登录 30 天，退出会撤销当前会话。从首页进入时，默认打开首个相册的第一张精修。
- **照片与版本**　修图师可创建相册。相册按原图、初修、精修分层，各阶段默认使用最新版本，历史版本及对应批注可在预览底部切换。新增交接文件先上传到「云盘」，后续由受控服务指定相册和阶段写入版本。
- **云盘**　顾客和修图师共用文件宫格。直接拖入文件或整个文件夹即可上传，支持多选和混合拖拽。文件夹会在当前目录创建，保留子目录和空文件夹。把内容拖到一个已有文件夹的图标上，可直接上传到该文件夹。同名文件夹会追加编号，同名文件分别保存。电脑双击打开文件夹或下载文件，手机点按进入文件夹。工具栏也可以选择上传文件或文件夹，单文件最大 5 GB。「上传任务」按路径显示逐文件进度，失败可重试。切换目录或相册时上传会继续。
- **预览**　列表用等比缩略图完整显示横竖照片。大图默认展示当前阶段，最多可并排对比两个阶段。对比默认同步缩放和拖动，可分别操作。电脑支持滚轮、方向键和全屏。手机支持双指缩放及放大后单指拖动。底部「列表」和「批注」可独立开关，手机默认收起两栏。
- **批注**　点击「添加批注」可直接写整图备注，也可用方框、圆圈或画笔标记区域后填写。线条保持 1 px，极小区域用彩点表示。点击区域批注正文可定位到照片对应区域。顾客和修图师均可编辑、删除批注。每条支持最多 8 张参考图，可多选上传、粘贴。点击缩略图进入全屏预览，支持电脑滚轮、手机双指缩放和放大后拖动。
- **多人审阅**　同一张照片的更新会在页面可见时约每 16 秒刷新，切回窗口也会触发刷新。保存时若同一条批注已被修改，页面会提示刷新后再编辑。

## 线上入口与存储

- 前端静态文件位于上海 COS 桶 `web-j-1306092557` 的 `vowdiff/` 目录。
- 前端生产构建读取 [`.env.production`](.env.production) 中的 `VITE_VOWDIFF_API_ORIGIN=https://vowdiff.daohelianlian.online:8443`，请求时自动拼接 `/api`。Caddy 在 `8443` 仅提供 `/api/*`，转发至 `127.0.0.1:4318`。API 允许生产前端来源 `https://web-j.escnsoft.com`。临时纯 IP HTTPS 入口已撤除。
- 相册位于南京 COS 桶 `jzn-1300886635` 的 `album-annotations/vowdiff/` 目录。相册索引为 `library-v1.json`，各相册清单为 `<相册 ID>/review-v1.json`。照片文件位于 `media/`，批注参考图位于 `annotations/`。相册对象以私有权限写入。
- 云盘使用同一存储桶的 `vowdiff/drive/` 目录。索引 `index-v1.json` 保存云盘文件夹及文件归属，早期上传的文件显示在根目录。原文件以独立 ID 写入 `files/`，经登录校验后使用 COS 短时签名地址直接下载。删除会先从共享列表移除，后台按记录清理对应对象。
- 大图读取所选阶段和版本的上传文件。API 验证会话后返回短时 COS 签名地址，直取失败时由 API 转发。加载进度按实际字节更新。缩略图使用独立的 WebP 文件。
- 交付时「5003618 · 入册照片」共有 62 组，初修和精修各 62 张，原图待补传。

## 本地运行

使用 Node 22.12 或更新版本。复制 `.env.example` 为 `.env`，填入 COS 凭证和两个不同的角色密码。本地测试使用独立的 `COS_OBJECT_PREFIX`，例如 `album-annotations-dev/`。开发模式下 Vite 将 `/api` 代理至 `127.0.0.1:4318`，生产构建默认接入线上 API。

~~~powershell
npm.cmd ci
~~~

分别在两个终端运行后端和前端，然后打开 Vite 输出的本地地址。

~~~powershell
npm.cmd run server
npm.cmd run dev
~~~

提交交付前检查后端语法并构建前端。

~~~powershell
node --check server/index.mjs
npm.cmd run build
~~~

Node 以单实例运行。相册写入按相册排队，清单成功写入 COS 后才返回成功。会话保存在 Node 运行账户的用户目录 `.vowdiff/<服务目录标识>/sessions.json`，API 重启后可继续使用有效会话。可以通过 `VOWDIFF_SESSION_FILE` 指定运行账户可读写的固定路径。发布时保留会话文件和运行账户，变更访问密码会使已发出的会话失效。

接入受控服务时，可通过 `VOWDIFF_ALBUM_UPLOAD_TOKEN` 为现有相册版本写入接口配置独立的 64 位十六进制随机令牌。调用方通过 `Authorization: Bearer <令牌>` 访问 `POST /api/albums/<相册 ID>/upload/<original|initial|final>?name=<文件名>`，指定相册和阶段并传入图片内容。该令牌只在服务端保存。

## Ubuntu 后端运维

生产服务器为 `124.221.98.52`，运行 Ubuntu 24.04 LTS。SSH 端口为 `22`，运维账号为 `ubuntu`。重装后的 ED25519 主机指纹为 `SHA256:gYFjNbnDQpiNPvTgpFXEPAgVujBVxZlzDV+PiOyWcKs`。

| 服务 | 监听 | 配置与数据 |
| --- | --- | --- |
| `vowdiff.service` | `127.0.0.1:4318` | 服务文件 `/etc/systemd/system/vowdiff.service`，代码 `/opt/app-stack/vowdiff/`，环境文件 `/etc/vowdiff/service.env`，会话 `/var/lib/vowdiff/sessions.json` |
| `caddy.service` | VowDiff 使用 `8443` | `/etc/caddy/Caddyfile`，域名证书位于 `/etc/caddy/vowdiff-domain-tls/` |

API 以 `vowdiff` 账户运行，由 systemd 开机启动。可用 `systemctl status vowdiff.service` 检查状态，或用 `sudo journalctl -u vowdiff.service -n 100` 查看日志。更新后端时保留服务环境文件及会话目录，并使用 Linux 对应架构的 `sharp` 运行时。仓库内的 Windows 安装脚本适用于历史部署。

本地 SSH 配置保存在 `.env.release.ssh.local`，可从 `.env.release.ssh.example` 复制。选择 SSH 密码或私钥文件作为登录凭证，首次连接或服务器重装后，核对 SSH 主机指纹。南京桶的相册与云盘凭证保存在服务器的 `/etc/vowdiff/service.env`，需要读写项目对象并删除 `album-annotations/vowdiff/drive/files/*` 下的文件。[COS API 授权说明](https://cloud.tencent.com/document/product/436/31923)

### 证书续签

当前证书有效至 **2027 年 3 月 15 日**（新加坡时间），Certbot 证书名为 `vowdiff-124-domain`，文件位于 `/etc/letsencrypt/live/vowdiff-124-domain/`。DNSPod 自动续期暂缓，`vowdiff-domain-renew.timer` 处于禁用状态。

在续签窗口运行 Certbot。命令等待 DNS-01 验证时，另开终端读取 `/var/lib/vowdiff-domain-acme/pending.json`，确认是本次生成的新记录，再到 DNSPod 添加 `_acme-challenge.vowdiff.daohelianlian.online` 的 TXT。

~~~bash
sudo /opt/app-stack/certbot/bin/certbot renew --cert-name vowdiff-124-domain --no-random-sleep-on-renew
~~~

签发成功后，运行证书安装脚本。脚本会核对域名和密钥，加载新证书并复测 API。

~~~bash
sudo env RENEWED_LINEAGE=/etc/letsencrypt/live/vowdiff-124-domain /usr/local/libexec/vowdiff-install-renewed-certificate
curl -i https://vowdiff.daohelianlian.online:8443/api/session
~~~

公网检查会验证 TLS。未携带会话时，`GET /api/session` 应返回 HTTP 401。

## COS 前端发布

从 `.env.release.example` 建立本地发布配置，再填入上海桶 `web-j-1306092557` 的 `vowdiff/` 读写身份 `VOWDIFF_PUBLISH_SECRET_ID` 和 `VOWDIFF_PUBLISH_SECRET_KEY`。如需指定生产 API 验证使用的顾客密码，填写 `VOWDIFF_RELEASE_CHECK_PASSWORD`，省略时读取本地 `.env` 的 `VOWDIFF_CLIENT_PASSWORD`。

~~~powershell
npm.cmd ci
if (!(Test-Path -LiteralPath .env.release.local)) {
  Copy-Item -LiteralPath .env.release.example -Destination .env.release.local
}
~~~

配置完成后，在项目根目录执行前端发布命令。

~~~powershell
npm.cmd run release
~~~

脚本构建前端并验证构建产物的 API 地址，上传和校验静态资源。顾客登录、相册列表、云盘列表和跨域校验通过后，才更新入口 HTML。退出码为 `0` 且输出 `线上入口已验证` 表示发布完成。发布目录保留切换前的 `previous-index.html`。

分段发布时，先运行 `npm.cmd run release:prepare` 构建前端和上传静态资源，再用输出的目录执行 `npm.cmd run release:publish -- "<发布目录>"`。第二步可使用同一目录重试。如果线上入口已被其他发布更新，重新执行准备步骤。

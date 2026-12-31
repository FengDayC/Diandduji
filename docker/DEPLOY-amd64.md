# 点读姬 · Linux x86_64 预构建版

适合资源有限的服务器。GitHub Actions 已构建 Web 应用和陪读接口，服务器只需 Docker Engine 和支持 `!override` 的 Docker Compose。数据库、认证与对象存储等服务仍会消耗内存和磁盘，首次部署需能拉取这些服务的镜像。已经有服务时，先看最后的升级说明。

## 下载与验证

推送到 `build/diandduji-amd64` 分支会触发构建。登录 GitHub，在仓库的 Actions 中打开成功的 **Diandduji Linux x86_64 download** 运行，下载带提交号的 Artifact。若工作流只在构建分支，按分支筛选运行。下载包保留 14 天，过期可以重新运行。

将 ZIP 解压到服务器上的新目录。从解压目录运行以下命令，先核对 Actions 运行摘要中的 SHA-256，再加载镜像。

```sh
uname -m  # x86_64
docker compose version
sha256sum -c SHA256SUMS
tar -xzf deploy.tar.gz
docker image load -i diandduji-linux-amd64.tar.gz
cd docker
docker image inspect --format '{{.Os}}/{{.Architecture}}' "$(cut -d= -f2 image.env)"
```

看到 `linux/amd64` 再继续。部署包中的 `image.env` 只记录本次提交对应的镜像名。生产密码只在服务器上配置。

## 首次部署

1. 在当前 `docker` 目录用 `(umask 077 && cp -n .env.example .env)` 创建配置，保留已有配置。替换全部占位凭据，包括数据库密码、MinIO 登录凭据、JWT 签名密钥和用该密钥签发的 anon、service_role 两个 JWT。按 `README.md` 核实角色，在可信的本机生成密钥，不向在线工具提交。不要将真实配置放进 Git。
2. 设置 `SELF_HOSTED=true`、`HOST_IP=实际域名`，并把 `SITE_URL`、`API_EXTERNAL_URL`、`SUPABASE_PUBLIC_URL`、`S3_PUBLIC_ENDPOINT` 设为同一 HTTPS 源，如 `https://books.example.com`。`ADDITIONAL_REDIRECT_URLS` 设为该源加 `/**`。检查存储配额，保留默认桶名或同步修改代理路径。
3. 按下一节启动服务后，在受限入口内完成首个账号注册，随后把 `DISABLE_SIGNUP` 改为 `true` 并运行下方的 `ddj up -d --no-build --no-deps auth`。对外开放前确认匿名注册关闭。
4. 使用 `nginx.conf.example` 或现有入口转发 HTTPS。保留 Authorization，代理覆盖 Host 和 X-Forwarded-Proto。上游端口只绑定本机，保持单个 Web 实例。完整说明见 `../apps/readest-app/docs/companion.md` 的自建部署章节，使用下方的预构建命令启动。

## 启动和检查

以下命令在 `docker` 目录执行。新终端需重新定义函数。两份 Compose 文件必须一起使用。源码构建用的 `compose.companion.yaml` 不参与本次部署。

```sh
ddj() {
  docker compose --env-file .env --env-file image.env \
    -f compose.yaml -f compose.image.yaml "$@"
}
ddj config --quiet && ddj up -d --no-build
ddj ps -a
```

确认一次性的 minio-setup 正常完成，其余服务正在运行。用 `ddj logs --tail=80 client` 检查 Web 日志。镜像找不到时，核对本次下载的 `image.env` 和已导入的镜像标签，无需编译。

通过外层访问验证后，打开网站并登录。用一本测试 EPUB 验证上传、跨端同步、阅读页的“Agent 陪读”、圈画和气泡。停止共享后，原临时令牌应失效。不要将令牌发到群聊中。

## 已有服务升级

先备份原有数据库、对象存储和私有配置，保留原 Compose 项目名、数据卷及代理设置。将新包解压到独立目录，沿用旧站点真实的 `.env`，载入本次镜像并确认镜像标签。对照 `README.md` 检查迁移，使用上方同一个 `ddj` 函数操作。已有部署且数据库已就绪时可执行以下命令。

```sh
ddj config --quiet &&
  ddj up -d --no-build --wait db &&
  ddj exec -T db /docker-entrypoint-initdb.d/zz-readest-migrations.sh &&
  ddj up -d --no-build --no-deps client
```

确认 db 容器已挂载新目录的迁移文件。保留旧镜像和备份用于回退，切勿使用 `down -v` 删除数据卷。重启 Web 容器后，需要重新开启陪读共享。

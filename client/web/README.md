# 即应 Web 客户端

基于 React、TypeScript、Vite 和 Tailwind CSS，通话媒体与部分逻辑和桌面端共享。项目总览见[仓库说明](../../README.md)，专项设计与部署入口见[文档目录](../../docs/README.md)。

## 本地开发

先在仓库根执行 `git submodule update --init --recursive`，再在本目录使用 pnpm 10.32.1 及现有锁文件安装依赖：

```sh
pnpm install --frozen-lockfile
pnpm dev
```

安装会构建固定于 `vendor/magicmeet` 的共享 SDK，并通过 workspace 注入宿主。手动修改或更新子模块提交后，执行 `pnpm build:meet-sdk` 重新构建；接入方式见[会议部署说明](../../docs/rtc/deployment.md)。

开发地址为 `http://localhost:20070`，业务API和WebSocket默认代理至 `http://localhost:20080`。需要连接其他开发服务时设置 `TARGET`，例如：

```sh
TARGET=http://127.0.0.1:20080 pnpm dev
```

`DOCUMENT_SERVER_TARGET`控制旧文档协作代理，默认 `http://localhost:20100`；当前独立MagicDoc接入方式见[配置和迁移](../../docs/documents/integration.md)。构建版本通过 `VITE_CLIENT_BUILD_COMMIT`注入，并输出 `version.json`。

## 校验和构建

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm preview
```

构建产物在 `dist/`。RTC真实浏览器／SFU专项使用独立测试Vite配置，执行步骤见[功能测试](../../docs/rtc/testing.md)。

`@/`指向 `src/`；共享媒体代码在 `../shared/`，组件目录为 `src/components/`。第三方许可见[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

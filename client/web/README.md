# 即应 Web 客户端

共享客户端逻辑位于 `client/sdk`，开发和构建命令会先生成同版本 WASM 与 TypeScript。需安装 Rust stable 及 `wasm32-unknown-unknown` target；原生移动构建还需对应平台 Rust target。统一接口、账号与平台边界见[客户端 SDK 接入](../../docs/clients/integrations.md)。


基于 React、TypeScript、Vite 和 Tailwind CSS，会议界面通过独立页面接入。项目总览见[仓库说明](../../README.md)，专项设计与部署入口见[文档目录](../../docs/README.md)。

## 本地开发

在本目录使用 pnpm 10.32.1 及现有锁文件安装依赖：

```sh
pnpm install --frozen-lockfile
pnpm dev
```

会议界面由配置的独立会议站提供，本客户端仅维护嵌入容器与入口。安装和构建不需要会议服务源码，接入方式见[会议部署说明](../../docs/rtc/deployment.md)。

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

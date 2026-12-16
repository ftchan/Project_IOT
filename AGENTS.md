## 项目启动

- 用户要求启动、重启或预览项目时，默认执行生产构建，构建成功后以生产模式开启局域网访问。仅在用户明确要求开发模式或热更新时启动 Vite 开发服务器。
- Windows 运行 `start-production.cmd`。macOS / Linux 运行 `npm run build && IOT_HOST=0.0.0.0 IOT_PORT="${IOT_PORT:-18872}" npm run start:lan`。
- 默认端口为 `18872`。用户指定的端口和访问范围优先。启动后验证服务可访问，并告知用户本机地址和实际可用的局域网地址。

## Cult UI

- Cult UI components are shadcn/ui registry items. Install them with
  `npx shadcn@latest add @cult-ui/<name>`; never recreate them by hand.
- Find component names and docs in https://www.cult-ui.com/llms.txt. Read a
  component's docs at https://www.cult-ui.com/docs/components/<name>.md before using it.
- Installed source lives in `components/ui/`. Edit it there; it is owned code,
  not a dependency.
- Components use Tailwind CSS v4 and shadcn theme tokens (`bg-background`,
  `text-foreground`, `ring-ring`). Style with tokens, not hardcoded colors.
- Animated components use `motion`. Respect `prefers-reduced-motion`.

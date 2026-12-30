# MediaWiki MCP Workbench

[English (US)](README.md) · **简体中文** · [下载发行版](https://github.com/SailRain/mediawiki-mcp/releases) · [MIT 许可](LICENSE)

让本地 AI 客户端连接一个或多个 MediaWiki 站点。你可以读取原始维基文本，查看渲染预览和差异，确认后再保存审阅过的草稿。项目也支持 Translate 翻译、文件上传和站务管理。

**无需账号即可试用。** 在配置向导中输入 `https://www.mediawiki.org`，选择匿名只读，然后让 AI 读取 `API:Siteinfo` 最新版源码并列出法语翻译单元。

## 安装

请先安装 [Node.js](https://nodejs.org/) 22.14 或更新版本。发行包已包含编译好的 JavaScript，适用于 macOS、Windows 和 Linux。客户端会自动启动本地进程，无需部署服务器或开放端口。

```sh
npm install -g https://github.com/SailRain/mediawiki-mcp/releases/download/v1.0.0/mediawiki-mcp-workbench-1.0.0.tgz
mediawiki-mcp init
mediawiki-mcp doctor
```

也可以[从源码构建](CONTRIBUTING.md)。命令行和工具说明默认使用美式英语，Wiki 内容可以使用站点支持的任何语言。

1. 为站点取一个简短代号，例如 `atlas`，然后输入 Wiki 地址。**先核对 API 地址，再输入凭证。** 如果自动识别失败，请在站点的 `Special:Version` 页面查找完整的 `api.php` 地址。
2. 根据下表选择认证方式。向导会验证站点和账号，将凭证保存到系统凭证管理器中。
3. 选择本地访问级别。建议先用 `read`，再运行 `doctor` 检查连接。检查过程不会保存页面。

| 认证方式 | 需要提供的内容 |
| --- | --- |
| OAuth 2.0 | 在自己的 Wiki 或中央注册站申请[仅限拥有者的访问令牌](https://www.mediawiki.org/wiki/OAuth/Owner-only_consumers)。在隐藏输入框内粘贴令牌本身。 |
| 机器人密码 | 站点启用此功能时，提供 `User@BotName` 和专用的[机器人密码](https://www.mediawiki.org/wiki/Manual:Bot_passwords)。请勿使用个人登录密码。 |
| 匿名访问 | 只需提供允许公开阅读的 Wiki 地址，写入工具会自动禁用。 |

每位用户使用自己的凭证，只申请实际需要的权限。默认配置文件位于用户主目录下的 `.config/mediawiki-mcp/config.json`。可以重复运行 `init` 添加其他站点。无桌面环境、环境变量、编辑标签、命名空间限制及多站配置见[配置指南](docs/configuration.md)。

## 连接 AI 客户端

将启动命令设为 `mediawiki-mcp`，参数设为 `serve`。支持 `mcpServers` 的客户端可以将下面的配置合并到现有设置中。

```json
{
  "mcpServers": {
    "mediawiki": { "command": "mediawiki-mcp", "args": ["serve"] }
  }
}
```

也可以参考 [Codex TOML](examples/clients.toml)、[Claude Desktop 或 Cursor JSON](examples/clients.json) 和 [VS Code JSON](examples/vscode.json)。如果桌面客户端无法找到命令，请填写可执行文件的绝对路径。Windows 客户端也可以[通过 Node 直接启动](docs/configuration.md#launching-with-node)。

修改配置后重新连接 MCP。先通过 `list_wikis` 查看各站点可用工具，再用 `auth_status` 核对身份。配置多个站点后，每次操作都要指定站点代号。

## 功能与权限

最多提供 **27 个工具**，其中 6 个可以写入 Wiki。实际可用范围取决于本地访问级别、站点功能和账号权限。站点仍会检查具体页面的保护条件。

| 模式 | 可用功能 |
| --- | --- |
| `read` | 搜索、按版本读取源码、查询关联页面、最近更改和历史、预览、对比差异、查看翻译单元。 |
| `edit` | 在只读功能基础上，支持创建和修改页面、翻译单元编辑、标记翻译。配置专用目录后可以上传和替换文件。 |
| `admin` | 另可移动、保护、巡查、回退、合并历史、删除与恢复、管理修订可见性、生成本站短链接、读取已删除内容和导入受限 XML。 |

### 示例任务

> 在 atlas 站点读取“世界地图集”的最新版源码，在导言里补充一句说明。先把渲染预览和差异发给我，等我同意后再保存。

1. `read_page` 返回原始源码和修订号。新建页面时，先用 `get_page_states` 核实目标不存在，基础修订号填 `0`。
2. `prepare_edit` 将草稿交给目标 Wiki 渲染，返回预览、差异和一次性审阅编号。此时尚未保存页面。
3. 确认后，`commit_edit` 重新检查目标，再提交审阅过的草稿。审阅编号在十分钟后或服务退出时失效。如果页面已被修改，需要重新读取和审阅。
4. 用 `verify_page` 检查保存结果。如果写入超时，先核对修订历史和操作日志，避免重复提交。

审阅编号可以绑定草稿，无法代替人的授权。建议在 AI 客户端开启写入确认。连接私人 Wiki 前，请阅读[安全与隐私说明](SECURITY.md)。AI 客户端可能会把所读取的内容发送给模型服务提供商。

## 操作指南

- [配置与故障排查](docs/configuration.md)
- [翻译单元与翻译标记](docs/translation.md)
- [文件上传与 XML 导入](docs/transfers.md)
- [站务与历史查询](docs/administration.md)
- [如何参与开发和测试](CONTRIBUTING.md) · [版本记录](CHANGELOG.md)

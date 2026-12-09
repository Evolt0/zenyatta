# 启用 `/fix` 的 GitHub Actions 执行器

默认不需要 GitHub 账号或令牌。`/ask` 和本机只读项目不依赖此执行器。**启用 `/fix` 意味着把经用户确认后生成的补丁发给 GitHub**：GitHub 会保存 dispatch 输入、运行记录、提交和 PR；公开仓库会公开相关代码。模型是否在本机与这个决定无关。不要为禁止外发的代码、含生产凭据的仓库或未获授权的项目启用。Zenyatta 不在宿主仓库写文件、不运行仓库命令，也不需要本机 Docker socket。

## 管理员一次性配置

1. 在**目标 GitHub.com 仓库**保护默认分支：要求人工评审、禁止强推、限制修改工作流和执行器配置的权限。审核其余 CI、webhook、机器人：新分支或 PR 不得触发带密钥、可写 token、生产部署或自托管 runner 的不可信代码。不要仅靠 `GITHUB_TOKEN` 的事件抑制；不要批准不安全的后续工作流。限制其他人写入 `zenyatta/fix-*` 分支。保持默认 token 权限只读，仅本模板作业申请指定写权限。
2. 审核 [模板](../../ops/zenyatta-fix.yml)，经正常代码评审安装为目标默认分支上的 **`.github/workflows/zenyatta-fix.yml`**，启用 Actions，允许 Actions 创建 PR（设置名称为 “Allow GitHub Actions to create and approve pull requests”；模板只创建，不批准、合并、部署）。只用一次性的 GitHub-hosted `ubuntu-24.04`。不要改成自托管、持久化 runner、特权 Docker 或使用私有部署凭据。固定的 checkout action SHA 和镜像 digest 应定期人工审核更新。
3. 在目标仓库 **Settings → Secrets and variables → Actions → Variables** 设置以下四个仓库变量。它们不是密钥，且只能由受信管理员维护。聊天输入不能指定其中任何一项。

   | 变量 | 内容 |
   | --- | --- |
   | `ZENYATTA_PATCH_ROOT` | 一个普通源码目录，如 `src` 或 `packages/app/src`，无首尾 `/`，不能选整个仓库、工作流、部署脚本、凭据目录或测试基础设施。只接受该目录的后代文件。 |
   | `ZENYATTA_CI_IMAGE` | 管理员审核的 Linux 镜像的完整 `registry/namespace/image@sha256:…`，必须是 64 位小写十六进制 digest，可匿名拉取，不声明 `VOLUME`、不内置密钥。必须提供 `/bin/sh`、兼容 GNU tar 的 `tar` 及预装的编译器、离线依赖和测试工具。 |
   | `ZENYATTA_COMPILE` | **真实编译或静态类型检查**命令；推荐调用镜像内的绝对路径编译入口。不得仅回显、空跑或忽略失败退出码。 |
   | `ZENYATTA_UNIT_TEST` | **真实单测**入口；应保证发现并运行预期测试，失败时非零退出。单测在另一个干净副本中运行；需要构建产物时应在这一入口内重新构建。不要依赖临时联网安装或上一步的工作目录。 |

   镜像中的依赖须适配被测提交和非 root 用户。工作目录固定 `/work`，默认 UID/GID `65534:65534`，`HOME=/tmp`。把不能由补丁替换的测试入口放在镜像中；编译/测试是否有意义取决于这两个入口和测试覆盖，成功状态**不证明代码安全**。
4. 为本机控制服务创建**仅覆盖显式允许仓库**的细粒度 PAT 或等价安装令牌：Metadata 读、Contents 读（分支与提交）、Actions 写（dispatch 和取消）、Pull requests 读。不要授予本机令牌代码写、PR 写、组织管理或工作流文件写。设过期时间，轮换或重新提供已续期的安装令牌；不要放入模型环境、对话、源码或普通日志。目标仓库自己的短时 `GITHUB_TOKEN` 才负责推送与开 PR。
5. 将本机两个文件只读挂载到控制容器，以 `ZEN_GITHUB_TOKEN_FILE` 指向仅含上述令牌的文件；`ZEN_FIX_TARGETS_FILE` 指向 JSON 映射。例如 `{"billing":{"repo":"example-org/billing","ref":"main"}}`。键必须是已授权的本机项目目录名，`ref` 是目标仓库**受保护的默认分支名**，不是用户输入、tag、提交号或 PR 分支。仍须单独给飞书用户授权该项目。用户在原私聊确认一次才会发起；不要给容器挂载 `/var/run/docker.sock`、可写源目录或宿主 Git 凭据。关闭全部修复目标时，可同时省略这两个文件。

## 执行与隔离边界

- 只支持带 `---` / `+++` 路径和标准 `@@` hunk 的 UTF-8 文本补丁，含末尾 LF，最多 **49,152 字节**。可使用 `diff --git` 和常规索引行；不支持带引号/空格/非 ASCII 的路径、隐藏路径、凭据文件名、重命名、复制、二进制或权限变更。仓库中不能有 symlink 或子模块；不下载 LFS 对象。需要这些特性的项目请使用人工 PR。路径过滤不等于内容脱敏，**仓库与补丁都不应含密钥**。
- 本机校验仓库、分支保护与固定工作流，按单次 UUID 只发一次 dispatch。执行器在新 checkout 的独立 Git index 应用补丁，检查**实际索引差异**的类型和路径，在运行代码前从索引创建候选提交。不会将编译产物、测试写入或 runner 环境打进 PR。
- 编译与单测分别通过标准输入获得同一提交的 Git tar 快照，不含 `.git` 和 checkout 凭据。两次 Docker 运行均无宿主目录/套接字挂载、无外部网络、无 Linux capabilities、无提权、非 root、只读根文件系统，只有临时工作区。每次上限 8 分钟、2 CPU、3 GiB RAM、256 进程；`/work` 至多 1 GiB，`/tmp` 至多 256 MiB。为防止仓库程序泄漏代码或向 Actions 注入命令，不转发其 stdout/stderr，不上传日志、缓存或制品。需要诊断时在单独的无凭据沙箱复现。
- 只有两次命令均成功，且发布前保护分支仍指向原提交，宿主发布步骤才会推送候选提交到新的 `zenyatta/fix-<UUID>` 并创建 PR；不覆盖已有分支、不合并。接收端通过固定 GitHub API 核对工作流、run 名称/事件/分支、首次尝试且成功，再核对开放 PR 的仓库 ID、base/head、机器人身份及提交父节点和补丁摘要，只返回核验的 GitHub PR URL。
- 隔离以前提可信为限：GitHub、宿主内核/Docker、checkout、受保护工作流、管理员及固定镜像须可信。容器不是对内核或容器引擎漏洞的绝对安全保证。禁止挂载云凭据或将访问密钥打包进镜像；不要让同仓库其他自动化提升候选代码的权限。dispatch 的 48 KiB 是本地硬上限，GitHub 自身的输入/服务配额也可能拒绝请求。

## 停止、失败与人工核对

控制端轮询上限 30 分钟（含队列），作业上限 22 分钟。停止/撤权时若已知 run ID，会尽力请求取消；若 dispatch 回执丢失，只按同一工作流、分支和 UUID 查找近期运行，绝不针对任意 run ID 操作。停止不是事务回滚：远端可能已完成，取消请求可能未送达；进程崩溃后也不会自动补发 dispatch。**未知状态不是失败证明，勿重新点击、重跑作业或立即提交新请求。**

在目标仓库 **Actions → Zenyatta fix** 按 `Zenyatta fix <UUID>` 核对 run，检查 `zenyatta/fix-<UUID>` 分支和同 base/head 的 PR。失败不返回成功链接。推送后 PR 创建失败可能留下单独分支；PR 创建回执丢失也可能已有 PR。由管理员检查提交的父节点、`Patch-SHA256` 和实际 diff，人工关闭/删除不需要的 PR 或分支。确需重做时，先解决旧 run 的状态，再让原用户发起并确认**新**请求。常见原因：默认分支未保护或已前移、工作流路径错误、仓库 Actions 权限不足、镜像 digest/依赖不符、路径超出源码目录、两次检查任一失败。管理员切勿绕过检查直接发布。

## 本地验证（不触碰真实账号）

`node --test test/github.test.ts` 使用本地 API doubles 和临时 Git 仓库，覆盖拒绝、取消、丢失回执与真实 `git apply`。可选容器测试仅在独立 Linux 测试机上运行：先预载兼容模板的固定 digest 镜像，然后设置 `ZENYATTA_TEST_CI_IMAGE` 为该完整镜像引用再运行同一命令；需要 Docker、Bash、Git、Node 24+、GNU `timeout`，镜像另需 `cat`、`id`、`ls`。不向 Zenyatta 生产容器暴露 Docker。此测试不创建远程分支或 PR。

参考：[GitHub workflow dispatch API](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event)、[工作流运行与取消](https://docs.github.com/en/rest/actions/workflow-runs)、[PR API](https://docs.github.com/en/rest/pulls/pulls)、[固定版本的 checkout](https://github.com/actions/checkout/tree/3d3c42e5aac5ba805825da76410c181273ba90b1)、[Docker run 隔离参数](https://docs.docker.com/reference/cli/docker/container/run/)。

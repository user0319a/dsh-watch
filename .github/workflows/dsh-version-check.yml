name: DSH 版本监测

# 每天三次。GitHub 的 cron 用 UTC，北京时间减 8 小时：
#   北京 09:00 = UTC 01:00
#   北京 15:00 = UTC 07:00
#   北京 21:00 = UTC 13:00
#
# 说明：GitHub 的 cron 不保证准点，高峰期可能延迟几分钟到几十分钟，属官方行为。
on:
  schedule:
    - cron: '0 1,7,13 * * *'
  workflow_dispatch:

permissions:
  contents: write
  issues: write

concurrency:
  group: dsh-version-watch
  cancel-in-progress: false

jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 10

    steps:
      - name: 检出仓库
        uses: actions/checkout@v4

      - name: 设置 Node
        uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: 运行版本检测
        id: check
        run: node check-dsh-release.mjs

      - name: 提交状态快照
        run: |
          set -e
          git config user.name  "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          if git diff --quiet -- state.json; then
            echo "state.json 无变化，跳过提交"
          else
            git add state.json
            git commit -m "chore: 更新版本状态快照 ($(date -u '+%Y-%m-%d %H:%M UTC'))"
            git push
          fi

      - name: 有新版本时开 Issue
        if: steps.check.outputs.has_change == 'true'
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          LATEST_ALPHA: ${{ steps.check.outputs.latest_alpha }}
          LATEST_STABLE: ${{ steps.check.outputs.latest_stable }}
          CHANGES: ${{ steps.check.outputs.changes }}
          RUN_OK: ${{ steps.check.outputs.run_ok }}
          # 通知收件人：被 @ 与被 assign 都会触发邮件通知
          # （机器人自己开的 Issue 默认不会给仓库主发邮件，必须显式 @ 或 assign）
          NOTIFY_USER: user0319a
        run: |
          set -e

          FINGERPRINT=$(printf '%s' "$CHANGES" | sha256sum | cut -c1-12)
          TITLE="[DSH 新版本] $LATEST_ALPHA 已发布"

          EXISTING=$(gh issue list --state open --search "in:title \"$TITLE\"" --json number --jq '.[0].number' || true)

          BODY=$(cat <<EOF
          @$NOTIFY_USER 检测到 DSH 新版本，请查看。

          ## 检测到 DSH 版本变化

          **检测时间**：$(date -u '+%Y-%m-%d %H:%M UTC')

          **变化内容**

          \`\`\`
          $CHANGES
          \`\`\`

          **当前版本**

          | 通道 | 版本 |
          |---|---|
          | alpha | \`$LATEST_ALPHA\` |
          | latest (稳定) | \`$LATEST_STABLE\` |

          **数据完整性**：\`$RUN_OK\`

          ---

          ### 下一步参考

          - 查看官方更新日志：https://github.com/deepseek-ai/deepseek-harness/releases
          - 本机升级清单：\`04_系统故障排查记录\01_操作规范\升级执行清单-0.2.0rc2到0.2.1-20261013.md\`

          > 本 Issue 由 \`.github/workflows/dsh-version-check.yml\` 自动创建。
          > 指纹：\`$FINGERPRINT\`
          EOF
          )

          if [ -n "$EXISTING" ] && [ "$EXISTING" != "null" ]; then
            echo "已存在开启中的同标题 Issue #$EXISTING，追加评论"
            gh issue comment "$EXISTING" --body "$BODY"
          else
            gh issue create --title "$TITLE" --body "$BODY" --assignee "$NOTIFY_USER"
          fi

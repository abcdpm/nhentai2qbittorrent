# 测试执行报告

- 时间：2026-12-25 00:51:55
- 分支/提交：main @ 697f09f

| 层 | 命令 | 结果 | 耗时 | 备注 |
|---|---|---|---|---|
| L1 静态与类型 | `bash -n / JSON / compose config / dockerfile-check / hadolint / 前端 --static` | 通过 | 1s |  |
| L2 单元 | `test-backend.sh --unit / test-frontend.sh --unit` | 通过 | 22s |  |
| L3 功能 | `test-backend.sh --functional / test-frontend.sh --functional` | 跳过 | 0s | 该模式无测试可执行（退出码 3） |
| L4 回归 | `test-backend.sh --regression / test-frontend.sh --regression` | 通过 | 22s |  |
| L5 环境与联动 | `compose config -q / git check-ignore .env / .dockerignore` | 通过 | 0s |  |

## 汇总
- 通过：4 ｜ 失败：0 ｜ 跳过：1
- 结论：全绿（退出码 0）

## 剩余风险
- L3 功能 被跳过：该模式无测试可执行（退出码 3）

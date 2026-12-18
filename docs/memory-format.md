# 记忆格式（一生协议 0.1）

存储、导出导入、MCP 服务器用的是同一种格式。

## 一条记忆

```json
{
  "id": "mem_…",
  "content": "每周三下午不安排会议",
  "domain": "work",
  "source": { "type": "user" },
  "created_at": "2026-12-15T08:00:00.000Z",
  "updated_at": "2026-12-15T08:00:00.000Z",
  "confidence": 1,
  "visibility": "partners",
  "tags": []
}
```

| 字段 | 取值 |
|---|---|
| `domain` | `work` `life` `learning` `relationships` `health` `finance` `other`。其中 `health` `finance` `relationships` 默认上锁 |
| `source.type` | `user` `proposal` `import` `workflow` `mcp` `channel`；`source.partner` 写是哪位伙伴或工具提议的，`source.ref` 写出处 |
| `confidence` | 0 到 1 |
| `visibility` | `private` 只有你自己；`local` 只给本机模型；`partners` 给持有该领域通行证的伙伴和工具 |

## 导出包

```json
{
  "format": "lifelong-protocol/memory-export",
  "version": "0.1",
  "exported_at": "…",
  "count": 2,
  "memories": [ … ]
}
```

导出包是明文 JSON，里面是你的全部记忆，请自己保管好。导入时 id 相同的默认跳过。

## MCP 工具

| 工具 | 作用 |
|---|---|
| `memory_search` | 按一句话搜索，只返回通行证允许的记忆 |
| `memory_get` | 按 id 读一条 |
| `memory_propose` | 提议一条新记忆，等主人同意 |

没有直接写入或删除的工具。

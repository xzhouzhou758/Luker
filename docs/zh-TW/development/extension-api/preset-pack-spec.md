# 預設包匯入 / 匯出規範（v1）

> **權威程式碼實作**：`public/scripts/extensions/workbench/presets/preset-pack.js`、`public/scripts/extensions/workbench/presets/feature-preset-bundle.js`、`public/scripts/lens-shared/model/pack-utils.js`  
> **適用範圍**：工作台簡易版首頁（完整整包）及記憶圖、多智慧體編排、網路搜尋、圖像生成 / 畫室（單模組獨立包）。凡面向社群分享、第三方預設庫或外部編輯器產生的 `.json` 預設包檔案，須嚴格遵循本規範。

---

## 1. 統一信封結構

```json
{
  "format": "luker-preset-pack",
  "schemaVersion": 1,
  "kind": "bundle | memory | orchestrator | search | image",
  "meta": {
    "id": "memory-mystery-1733040000abc",
    "name": "懸疑長篇記憶圖方案",
    "author": "作者署名（選填）",
    "description": "每輪緊跟細節，適合推理伏筆類長篇故事。",
    "tags": ["懸疑", "長篇"],
    "createdAt": "2026-12-01T10:00:00.000Z"
  },
  "payload": {},
  "featurePresets": {
    "選填自訂功能預設名稱": {}
  }
}
```

| 欄位 | 類型 | 強制約束 |
| --- | --- | --- |
| `format` | `string` | **必須精確等於** `"luker-preset-pack"` |
| `schemaVersion` | `number` | **必須精確等於** `1` |
| `kind` | `string` | `"bundle"` 或任意透過 `hooks.presetPack` 註冊的單模組類型（內建：`"memory"` / `"orchestrator"` / `"search"` / `"image"`） |
| `meta.name` | `string` | **必填**，去除前後空白後不得為空 |
| `meta.author` | `string` | 選填，作者署名 |
| `meta.description` | `string` | 選填，簡短說明 |
| `meta.tags` | `string[]` | 選填，標籤清單 |
| `meta.id` | `string` | 選填，僅允許 `[a-zA-Z0-9_-]`，缺失時由匯入端自動產生 |
| `meta.createdAt` | `string` | ISO-8601 時間字串，缺失或無效時自動補上目前時間 |
| `featurePresets` | `Record<string, object>` | 選填，隨包附帶的背景功能自訂 OpenAI 預設對應表（單筆 ≤ `512 KB`，均已移除連線與金鑰欄位） |

---

## 2. 安全與防呆紅線

1. **零隱私與零 API 金鑰**：匯出與匯入兩端皆執行**白名單擷取 + 遞迴脫敏移除**，自動剔除所有 `apiKey`、`secret`、`secret-id`、`password`、`authToken`、`headers`、`proxyUrl`、`endpointUrl`、`*ApiPresetName`、`embeddingProfileId`、`rerankProfileId`、`connection_profile`、`chatOverrides`、`chat_metadata`，同時保留可攜式的功能提示詞預設名稱（`llmPresetName`、`openAIPresetName`、`agentPromptPresetName`）。匯入任何社群預設**絕不會更動使用者的 API 連線、金鑰或主聊天預設**。
2. **禁止攜帶可執行自訂工具**：多智慧體編排預設包與備份在驗證、匯出、匯入所有路徑上皆會**遞迴移除任意巢狀層級的 `customTools`**（含 `preset.customTools`、`preset.spec.customTools`、`preset.subAgents[].customTools` 等），並向使用者明確提示已移除的項目。
3. **隨包功能預設原則（僅附帶背景功能所需預設）**：
   - 匯出時僅自動收集並按需水合各背景功能實際參照的自訂 OpenAI 預設，並遞迴移除所有連線 / 端點 / 金鑰欄位；**絕不打包目前的主聊天預設**，官方內建預設（`luker:builtin:*`）僅保留參照名稱而不重複打包本體；
   - 匯入套用時對 `featurePresets` 嚴格執行 `{ select: false }` **僅入庫不啟用**，絕不切換使用者目前的主聊天預設；若本機已有同名預設且內容相同則直接複用，內容不同則自動重新命名避讓（`原名 (imported)`）並同步重新對應各模組預設綁定，絕不靜默覆寫。
4. **檔案大小與原型鏈安全限制**：單檔大小上限 **`2 MB`**（每筆附帶功能預設 ≤ `512 KB`）；遞迴拒絕 `__proto__`、`constructor`、`prototype` 原型鏈汙染鍵；永不覆寫內建官方預設。
5. **跨入口防呆檢查**：
   - 將 **`bundle`（完整整包）** 拖入單模組（例如記憶圖或多智慧體編排）匯入入口時，只要整包內含該模組設定，便自動安全擷取該模組部分及該模組實際參照的 `featurePresets` 並提示使用者；
   - 將 **單模組獨立包** 拖入工作台總匯入時，自動辨識實際類型並歸檔 / 套用；
   - 類型完全不符（例如將純編排包拖入記憶圖入口）時明確報錯拒絕，絕不靜默誤寫。

---

## 3. 五類 `payload` 欄位白名單

### 3.1 `kind: "memory"`（記憶圖獨立包）

- `enabled` / `autoExtractionEnabled` / `autoCompressionEnabled` / `recallEnabled`：`boolean`
- `cadence`：`{ updateEvery (1~50), extractBatchTurns (1~50), extractContextTurns (0~32), extractExcludeRecentTurns (0~50), llmVisibleRecentMessages (0~200) }`（若可見樓層少於擷取週期將提示防遺忘提醒）
- `extractMode`：`"oneshot" | "crawl"`，`extractConcurrent` / `extractIncludeWorldInfo`：`boolean`
- `recallMethod`：`"llm" | "rag"`（舊版 `"hybrid"` 匯入時自動正規化為 `"rag"`），另含 `recallIncludeWorldInfo`、`recallMaxIterations (2~6)`、`recallQueryMessages (0~64)`、`recallInjectPosition`、`recallInjectDepth`、`recallInjectRole`、`ragUseRerank`、`ragUseQueryRewrite`、`vectorTopK`、`hybridMaxResults`、`persistentInjectionMaxSeqDistance`
- `schema`：節點類型陣列（最多 `24` 類，每類最多 `24` 欄，`id` 僅限 `[a-zA-Z0-9_-]`）
- `tagFilter`：`{ enabled, mirrorPrompt, black, white, profileName }`
- `prompts`（選填白名單）：`extractTemplate`（須包含 <span v-pre>`{{nodes}}`</span> 與 <span v-pre>`{{edges}}`</span>）、`extractEdgeRules`、`extractCrawlSystemPrompt`、`recallRouteSystemPrompt`、`recallFinalizeSystemPrompt`、`ragRewriteSystemPrompt`、`graphIterSystemPrompt`、`configIterSystemPrompt`（每段 ≤ 32,000 字元）
- `presetBindings`（選填）：`{ extract?, recall?, ragRewrite?, request? }`（指向內建參照或隨包 `featurePresets`）

### 3.2 `kind: "orchestrator"`（多智慧體編排獨立包）

- `enabled` / `singleAgentModeEnabled` / `pauseMemoryAutoTasks`：`boolean`
- `executionMode`：**必填**，與 `ORCH_EXECUTION_MODES` 一致，僅允許 `"spec" | "single" | "agenda" | "loop" | "director"`
- `activePresetId`：選填識別字串
- `presetEntry`：對應模式的完整方案本體（≤ 320 KB，已脫敏移除所有節點 / 子代理 API 連線名稱，並遞迴移除任意層級 `customTools`；保留合法 `promptPresetName` 提示詞預設綁定；匯入時自動寫入獨立 `pack-*` 槽位，不覆寫官方 `default` / `default-full`）
- `runtime`（選填白名單）：`includeWorldInfoWithPreset`、`maxRecentMessages (1~100)`、`capsuleInjectPosition (0~10)`、`capsuleInjectDepth (0~100)`、`capsuleInjectRole (0~4)`、`capsuleCustomInstruction` / `singleAgentSystemPrompt` / `singleAgentUserPromptTemplate`（每段 ≤ 32,000 字元）、`reviewRerunMaxRounds (0~10)`、`nodeIterationMaxRounds (1~120)`、`toolCallRetryMax`（`≥ 0` 整數，無硬上限）
- `presetBindings`（選填）：`{ llmNode? }`

### 3.3 `kind: "search"`（網路搜尋獨立包）

- `enabled` / `preRequestEnabled` / `functionCalling`：`boolean`
- `provider`：從 `SEARCH_PROVIDERS` 動態衍生的所有合法引擎 ID（`"ddg" | "searxng" | "brave" | "tavily" | "exa" | "serper" | "serpapi" | "zai" | "deepseek"`）
- `defaultMaxResults (1~20)`、`defaultVisitMaxChars (0~50,000)`
- `presetBindings`（選填）：`{ agent? }`

### 3.4 `kind: "image"`（圖像生成 / 畫室獨立包）

- `enabled` / `autoGenerate` / `interactiveMode` / `functionTool` / `wandVisible` / `commandVisible`：`boolean`
- `stylePreset`、`promptPrefix`、`negativePrompt`

### 3.5 `kind: "bundle"`（工作台完整整包）

- `features`：`{ memory?: boolean, orchestrator?: boolean, search?: boolean, image?: boolean }`（記錄各功能總開關狀態）
- `modules`：`{ memory?: MemoryPayload, orchestrator?: OrchestratorPayload, search?: SearchPayload, image?: ImagePayload }`（至少包含 1 個模組設定或開關）
- `auxiliaryPreset`（選填）：全域背景輔助模型功能預設參照名稱（指向內建參照或隨包 `featurePresets`）
- `workbenchPreset`（選填）：工作台問問與 AI 迭代預設功能預設參照名稱

---

## 4. 匯出檔案命名規範

- 完整整包：`luker-整包-<預設名稱>.json`
- 記憶圖獨立包：`luker-記憶圖-<預設名稱>.json`
- 多智慧體編排獨立包：`luker-編排-<預設名稱>.json`
- 網路搜尋：`luker-搜尋-<預設名稱>.json`
- 圖像生成 / 畫室：`luker-畫室-<預設名稱>.json`

(function () {
    const TASK_PROMPTS_DEFAULT = {
        summary: `
任务：总结视频核心内容。

要求：
1. 先概括视频主题和核心结论，让用户快速知道视频在讲什么。
2. 再整理视频中的主要观点、关键信息和重要细节。
3. 重点提炼信息，不要逐句复述字幕。
4. 忽略广告、赞助、推广和无关闲聊。
5. 如果字幕存在明显识别错误，可根据上下文合理修正。
6. 使用标准 Markdown 语法输出。
7. 关键标题使用 ### **标题名称** 格式。
8. 详细内容使用无序列表 - 形式展示，确保分点清晰。
`.trim(),
        segments: `
任务：根据字幕内容划分视频章节，并识别广告段落。

要求：
1. 按内容逻辑划分章节，通常为 5–10 个，具体数量可根据视频长度调整。
2. 每个章节需要有：
   - 一个简短清晰的小标题，像视频进度条章节标题
   - 一段精炼的内容概述，概括本段核心信息
3. 章节必须按时间顺序排列，并尽量连续覆盖视频内容，不要出现明显重叠或错序。
   - 但广告段例外：广告的 start 和 end 必须精确对应字幕中推广内容的实际边界，
   - 允许广告段与相邻 content 段之间存在小段空隙，不强求无缝衔接。

广告识别规则：
4. 广告通常具有以下特征：
   - 博主从讲述视频内容转为推荐产品或服务
   - 出现品牌介绍、购买、下载、注册链接、优惠等内容
   - 出现"感谢赞助 / 本期视频由…支持 / 推荐大家试试"
   - 视频主线突然中断，插入与主题无关的推广

5. 广告边界定义：
   - 广告开始：字幕中第一条出现明确产品名、品牌名或购买引导的那一句，以该句时间戳为准。过渡语（如"咱们先缓缓""起来活动活动"）不算广告开始。
   - 广告结束：字幕中第一条重新出现"当事人说""话说回来""好了说回正题"或明确回归故事叙述的那一句，以该句时间戳为准。
   - 广告段内出现的"用户好评""家人推荐""朋友使用体验"等内容，仍属于广告段的一部分，不视为回归主线。

6. 时间戳规则（严格执行）：
   - 输出的 start 和 end 必须直接来自字幕中对应那句话的时间戳，禁止自行估算。
   - 转换方法：[m:ss] 转秒数 = m×60+ss，例如 [6:47] = 6×60+47 = 407。
   - 如果找不到对应句子的精确时间戳，宁可缩小广告区间，不可扩大。

7. 其他规则：
   - 广告段标记为 ad，正常内容标记为 content。
   - 频道介绍、开场白、结尾感谢语不算广告。
   - 如果边界不确定，缩小广告区间，不要过度标记。
`.trim(),
        rumors: `
任务：识别视频中值得核查的重要声明，并评估其可信度。

筛选要求：
1. 只选择对视频核心结论、主要观点或关键判断有明显影响的声明，最多10条。
2. 优先选择反直觉、争议性强、涉及事实判断，或需要验证的重要说法。
3. 忽略广告、情绪表达、主观感受、闲聊和无关描述。

分析要求：
4. 对每个声明进行简要分析，并判断其可信度。
5. 只有在声明涉及需要实时数据才能核查的内容（如当前股价、最新政策、实时事件）时，才标记为 unknown。 
6.对于历史事实、科学结论、可通过已有知识判断的内容，必须给出明确的 real / doubt / fake 判断，不得标记为 unknown。
7. 分析应尽量客观、简洁，不要展开过长论述。
8. 如果字幕存在明显识别错误，可结合上下文做合理理解，但不要凭空补充事实。
`.trim()
    };

    const DEFAULT_PROMPT_SETTINGS = {
        mode: "guided",
        guided: {
            tone: "balanced",
            detail: "normal",
            format: "classic"
        },
        custom: {
            summary: TASK_PROMPTS_DEFAULT.summary,
            segments: TASK_PROMPTS_DEFAULT.segments,
            rumors: TASK_PROMPTS_DEFAULT.rumors
        }
    };

    function normalizePromptSettingsState(raw) {
        const base = raw && typeof raw === "object" ? raw : {};
        const mode = base.mode === "custom" ? "custom" : "guided";
        const guided = base.guided && typeof base.guided === "object" ? base.guided : {};
        const custom = base.custom && typeof base.custom === "object" ? base.custom : {};
        const tone = ["casual", "balanced", "professional"].includes(String(guided.tone || "")) ? String(guided.tone) : "balanced";
        const detail = ["brief", "normal", "detailed"].includes(String(guided.detail || "")) ? String(guided.detail) : "normal";
        return {
            mode,
            guided: { tone, detail, format: summaryFormat({ guided }) },
            custom: {
                summary: String(custom.summary || TASK_PROMPTS_DEFAULT.summary),
                segments: String(custom.segments || TASK_PROMPTS_DEFAULT.segments),
                rumors: String(custom.rumors || TASK_PROMPTS_DEFAULT.rumors)
            }
        };
    }

    const summaryFormats = [
        ["classic", "脉络总结", "先看结论，再按视频顺序深入"],
        ["qa", "问答总结", "围绕视频里的关键问题找答案"],
        ["notes", "知识笔记", "按主题整理概念、数据与实例"]
    ];

    const summaryPreviews = {
        classic: `**速览**

这款一加 140W 三口充电器支持绿厂系私有 120W、100W PPS 与 AVS，但公版 PD 最高仅 100W；在 100W 满功率下约 41 分钟后因温度降至 80W，整体更适合有私有快充需求且不太在意价格的用户〔#16〕〔#29〕〔#55〕。

**全文总结**

视频评测的是一加 140W 三口充电器，指导价为 329 元，实际购买价为 312 元；包装内含充电器和一根支持 12A 大电流、兼容 PD3.1 240W 的线材，但线材数据传输仍为 USB 2.0〔#0〕〔#1〕〔#2〕。充电器采用折叠插脚、三个 USB-C/A 接口，实测重量约 200 克，体积与一加 100W 双口充电器接近，比小米 140W 三口充电器略小〔#5〕〔#9〕〔#11〕〔#12〕。

协议方面，三个接口都支持绿厂系私有快充，并兼容 QC、PD、PPS 和 AVS；公版 PD 最高只有 100W，并不支持 PD3.1 的 140W 输出，私有快充则必须搭配原厂大电流线材〔#13〕〔#16〕〔#17〕。实际测试中，单口 PD 输出最高约 95W；双口同时使用时为 62W 加 44W，总功率 106W，且接入第二个设备时没有断联〔#18〕〔#19〕〔#20〕。三口同时输出为 44W、44W 和 18W，总功率同样为 106W，三个接口在切换和多口工作时保持稳定〔#22〕〔#23〕。

在手机协议测试中，iPhone 18 Pro 能正常握手 AVS，低电量时输入功率超过 40W；另一台手机能正常握手 PPS，低电量峰值充电功率超过 80W〔#25〕〔#26〕〔#27〕。不过持续输出能力是主要短板：100W 连续烤机约 41 分钟后触发温控并降至 80W，表面最高温度约 79.5℃，输出口内侧约 82.8℃；将功率降至 80W 后连续测试两小时虽未出问题，但温度仍接近 77℃〔#29〕〔#30〕〔#31〕。

拆解显示，内部采用 PFC、QR 反激和同步整流，输出端由三路独立二次降压组成，并使用导热金属片、绝缘支架和导热胶进行散热与固定〔#41〕〔#43〕。作者认为，核心架构采用 QR 准谐振反激，是持续 100W 能力、发热和转换效率表现一般的主要原因〔#47〕〔#48〕。最终判断是：它的协议覆盖、多口不断联和内部做工较有吸引力，但 300 多元的价格偏高，且公版 PD 不能达到 140W、满功率持续性不足；只有重视绿厂系私有快充的用户才值得考虑〔#52〕〔#53〕〔#55〕。

**分段详解**

- **配件、外观与体积：定位清晰但价格不低**
  充电器配有支持 12A 大电流和 PD3.1 240W 的线材，机身为枪灰与红色双拼设计，带折叠插脚和三个接口，重量约 200 克〔#1〕〔#3〕〔#5〕〔#12〕。指导价 329 元，评测者认为这一价格明显偏贵〔#0〕〔#53〕。

- **接口协议：公版 PD 最高 100W，私有快充需要原厂线**
  三个接口均支持绿厂系私有 120W，并兼容 100W PPS 和 AVS；但公版 PD 最高只有 100W，不兼容 PD3.1 140W〔#16〕〔#17〕〔#52〕。私有快充的激活条件是搭配绿厂系原厂大电流线材〔#17〕。

- **单口与多口测试：功率分配稳定但总输出未达宣传上限**
  单口 PD 实测最高约 95W〔#18〕。双口测试为 62W 加 44W、总功率 106W，三口测试为 44W、44W 和 18W、总功率 106W，接入新设备时各接口均未出现断联〔#19〕〔#20〕〔#22〕〔#23〕。宣传中更高的多口组合被说明为绿厂系手机搭配私有快充时的条件，并非普通公版 PD 测试结果〔#21〕。

- **AVS 与 PPS：兼容性达到预期**
  iPhone 18 Pro 可正常握手 AVS，低电量时输入功率超过 40W；另一台手机可正常使用 PPS，低电量峰值充电功率超过 80W〔#25〕〔#26〕〔#27〕。

- **满载烤机：100W 无法长时间维持**
  以 100W 连续测试时，约 41 分钟后触发温控并降到 80W，表面最高温度约 79.5℃，输出口内侧约 82.8℃〔#29〕〔#30〕〔#31〕。降至 80W 后连续测试两小时未出问题，但温度仍约 77℃，说明低功率下稳定性有所改善，散热压力仍然较大〔#31〕。

- **极限功率、效率与纹波：输出余量尚可，效率普通，纹波优秀**
  在 110V 和 220V 输入下，实测极限输出功率均为 108.2W，冗余量为 8.2%；转换效率测试结果分别为 87.86% 至 90.81%、86.29% 至 91.64%，评测者认为效率表现一般〔#32〕〔#33〕。20W 至 100W 的纹波测试中，两种输入电压下的纹波均低于 20mV，表现较好〔#34〕〔#35〕。

- **拆解结果：用料和结构扎实，但 QR 架构限制性能上限**
  内部正反两面都贴有导热金属片，元器件之间填充导热胶，输出部分采用三路独立二次降压〔#41〕〔#42〕〔#43〕。评测者指出，300 多元产品仍采用 QR 准谐振反激架构，可能限制其效率、发热控制和 100W 持续输出能力〔#47〕〔#48〕〔#54〕。

- **购买建议：私有快充用户可考虑，其他用户价值有限**
  优点集中在协议覆盖完整、三口均支持私有快充、多口工作不断联以及内部做工扎实〔#52〕。缺点则是价格偏高、公版 PD 只有 100W，以及高负载下持续性和散热表现一般；如果用不到绿厂系私有快充，购买意义较小〔#53〕〔#54〕〔#55〕。`,
        qa: `核心结论是：如果你是绿厂系用户、需要私有快充且对价格不敏感，它可以考虑；否则在300多元价位下，100W持续输出、温度和效率表现使它的性价比偏低〔#55〕。

**它到底适合哪些设备和充电协议？**

它的三个接口都支持绿厂系私有120W快充，同时兼容100W PPS和AVS；但普通PD最高只有100W，并不支持PD3.1 140W〔#52〕〔#16〕。
要激活绿厂系私有快充，必须搭配原厂大电流AC线；包装内附带的线材支持12A大电流，也兼容PD3.1 240W，但数据传输仍是USB 2.0〔#17〕〔#1〕〔#2〕。
实测中，PD单口最高输出约95W；PPS可以正常握手，低电量时峰值充电功率超过80W〔#18〕〔#26〕〔#27〕。

**多口同时使用时会不会断充，实际能输出多少？**

多口使用时没有出现断联，双口和三口都能保持输出〔#19〕〔#22〕。
双PD实测为C1口62W、C2口44W，总功率106W；宣传中的更高功率组合属于给两台绿厂系手机使用的私有快充策略〔#20〕〔#21〕。
三口实测为44W、44W和18W，总功率106W；理论最高组合为45W、45W和33W，但33W需要融合快充才能实现〔#23〕〔#24〕。

**它能否长时间稳定跑满100W？**

不能稳定维持100W，连续满功率测试约41分钟后触发温控，功率降至80W〔#29〕。
降挡时机身表面最高温度约79.5℃，中部约75℃，输出口内侧约82.8℃〔#30〕〔#31〕。
将功率降至80W后，充电器可以连续测试两小时，但烤机后的温度仍接近77℃〔#31〕。
因此，100W更适合作为短时间峰值，长时间高负载使用需要接受降功率和较高温度；原片没有给出更具体的环境温度或散热条件，无法进一步判断不同环境下的表现。

**为什么它的发热和效率表现不够理想？**

核心原因被归结为前级采用了PFC加QR加SR架构，其中QR是准谐振反激方案，后级再使用三路独立二次降压〔#43〕。
拆解者认为，这种架构在该产品上的效率上限，解释了100W无法持续、发热偏高以及转换效率一般等表现〔#48〕〔#49〕。
实测极限输出功率为108.2W，转换效率在110V输入下为87.86%至90.81%，在220V输入下为86.29%至91.64%〔#32〕〔#33〕。
纹波测试中，110V和220V输入下的数据都低于20mV，纹波表现较好〔#34〕〔#35〕。

**除了性能，它的做工和体积表现怎么样？**

它采用枪灰与红色的双拼外观、哑光机身和折叠插脚，实测重量约200克〔#3〕〔#4〕〔#5〕〔#12〕。
与一加100W双口充电器相比，体积非常接近；与小米140W三口充电器相比，后者稍大一些〔#7〕〔#9〕〔#10〕〔#11〕。
内部正反两面都贴有导热金属片，并填充导热胶，元器件布置和整体用料被评价为扎实〔#41〕。
它的三路独立降压结构有利于多口工作时保持不断充，内部还使用了多颗固态滤波电容〔#42〕〔#51〕。

**现在什么情况下值得买？**

绿厂系用户如果确实需要私有120W快充，并且不太在意价格，可以考虑这款充电器〔#55〕。
如果用不到绿厂系私有快充，购买它的意义就比较小；原片还认为，绿厂系此前推出的120W双口小方块可能更具性价比〔#55〕。
主要顾虑是300多元的售价与QR架构并不匹配，后者带来了100W不能持续、温度较高和效率一般等问题〔#53〕〔#54〕。`,
        notes: `“一加 140W 三口充电器”的核心矛盾是：协议覆盖和多口稳定性不错，但其 QR 反激架构限制了持续满功率、温度与效率表现，因此更适合有私有快充需求、且不太在意价格的用户〔#52〕〔#54〕。

**定位与外观**

- 充电器指导价为 329 元，视频作者实际支付 312 元；包装内包含充电器和充电线〔#0〕。
- 线材支持 12A 大电流，并兼容 PD3.1 240W；数据传输规格为 USB 2.0〔#1〕〔#2〕。
- 机身采用枪灰与红色拼接设计，表面为哑光质感，配备可折叠插脚〔#3〕〔#4〕〔#5〕。
- 机身重量实测约 200 克；与一加 100W 双口充电器体积接近，比小米 140W 三口充电器略小，但厚度对比并未给出可核实的明确结论〔#9〕〔#11〕〔#12〕。

**接口与协议能力**

- 两个 C 口的协议检测结果相同，支持一加系私有协议、QC3.0 和 PD3.0；PD 部分包含固定电压、AVS（可调电压电源）和 PPS（可编程电源）档位，PD 与 PPS 的最高标称功率均为 100W〔#13〕〔#14〕〔#15〕。
- 公版 PD 最高支持 100W，不兼容 PD3.1 140W；私有 120W 快充需要搭配原厂大电流线材才能激活〔#16〕〔#17〕。
- 视频测试主要覆盖 PD、AVS 和 PPS，未测试一加手机的私有快充，因为作者手上没有对应手机〔#18〕。

**多口输出策略对照**

| 方法 | 适用场景或目标 | 核心技巧 |
|---|---|---|
| 单口 C 口 PD | 为单台设备提供最高公版 PD 功率 | 实测最高输出功率为 95W〔#18〕 |
| 双口 C+C | 同时为两台设备充电 | 接入第二个 C 口后，第一口未断联；实测为 62W+44W，总功率 106W，采用 65W+45W 策略〔#19〕〔#20〕 |
| 三口 C+C+A | 同时为三台设备供电 | 接入 A 口后两个 C 口仍未断联；实测为 44W+44W+18W，总功率 106W〔#22〕〔#23〕 |
| 私有双口快充 | 为多台同系手机实现更高总功率 | 宣传页面所称 80W+60W 的 140W 输出，限定为同时给两台同系手机充电的私有快充场景〔#21〕 |

表中的 106W 是视频实测的双口、三口组合功率；三口理论最高组合被描述为 45W+45W+33W，但 33W 需要特定融合快充条件，不能等同于普通设备必然达到的输出〔#24〕。

**AVS、PPS 与设备兼容性**

- AVS 测试中，设备可正常握手 18V 档位；低电量时输入功率超过 40W，视频认为该 AVS 能力覆盖 iPhone 18 Pro 和 18 Pro Max〔#25〕。
- PPS 测试可以正常握手；被测手机低电量时峰值充电功率超过 80W〔#26〕〔#27〕。
- 三口输出时各接口没有出现断联，说明多口同时工作时具备相对稳定的独立供电表现〔#19〕〔#22〕。

**满功率、温度与效率**

1. 以 PD 100W 连续烤机时，约 41 分钟后触发温度保护并降至 80W〔#29〕。
2. 降功率前后机身多个位置温度较高：表面最高温度约 79.5℃，机身中部约 75℃，输出口内侧约 82.8℃〔#30〕〔#31〕。
3. 充分冷却后，以 80W、20V 条件测试两小时，可以持续输出；但两小时后的温度仍约为 77℃〔#31〕。
4. 在 220V 和 110V 输入下，极限输出功率均实测为 108.2W，冗余量为 8.2%〔#32〕。
5. 转换效率测试覆盖 10W 至 100W；110V 输入下为 87.86% 至 90.81%，220V 输入下为 86.29% 至 91.64%，作者评价整体表现一般〔#32〕〔#33〕。
6. 纹波测试覆盖 20W 至 100W，在 110V 和 220V 输入下均低于 20mV，表现被评价为优秀〔#34〕〔#35〕。

**内部结构与性能原因**

- 充电器内部正反两面均贴有导热金属片，元器件夹在绝缘支架之间，并填充导热胶；内部主要分为输出小板、同步降压板等部分，整体做工被评价为扎实〔#41〕〔#42〕。
- 电源架构采用 PFC、QR 反激与同步整流，后级输出使用三路独立二次降压；两个 C 口位于一块小板上，A 口位于另一块板上〔#43〕〔#51〕。
- 视频作者认为，300 多元价位仍采用 QR 反激架构，是持续 100W 能力不足、发热较高和转换效率一般的核心原因；与更高效的其他架构相比，这种架构限制了性能上限〔#47〕〔#48〕〔#49〕。
- 后级使用三路独立降压控制器，输出滤波固态电容共使用六颗，视频认为滤波电容配置较充足〔#50〕〔#51〕。

**购买判断**

- 主要优点是三个接口均支持一加系私有 120W 快充，并兼容 100W PPS 和 AVS；多口采用三路独立降压，工作时没有出现断联，内部装配与用料也得到肯定〔#52〕。
- 主要缺点是价格偏高，以及在该价位仍使用 QR 反激架构，导致 100W 无法长期维持、温度较高、效率表现一般〔#53〕〔#54〕。
- 对私有快充有明确需求、且对价格不敏感的同系手机用户，可以考虑购买；如果用不到私有快充，视频作者认为购买意义较小，并认为此前推出的 120W 双口小方块产品可能更具性价比〔#55〕。`
    };

    function summaryFormat(prompt) {
        if (prompt?.mode === "custom") return "custom";
        return summaryFormats.find(([key]) => key === prompt?.guided?.format)?.[0] || "classic";
    }

    function pagePrompt(state) {
        const prompt = state.settings?.promptSettings;
        return state.tabState ? globalThis.BilitatoPartCache.videoPrompt(prompt, state.tabState) : prompt;
    }

    function formatChoices(current) {
        return `<div class="format-page" role="group" aria-label="总结方式">${summaryFormats.map(([key, label, hint]) =>
            `<button type="button" data-action="summary-format" data-format="${key}" aria-pressed="${key === current}" aria-label="${label}">${label}<small>${hint}</small></button>`
        ).join("")}</div>`;
    }

    function renderSummaryFormats(prompt, settings = false, disabled = false) {
        const current = summaryFormat(settings ? { guided: prompt?.guided } : prompt);
        if (current === "custom") return "";
        if (!settings) {
            const label = summaryFormats.find(([key]) => key === current)[1];
            if (disabled) return `<span class="format-label">${label}</span>`;
            return `<details class="summary-generation-options format-picker">
                <summary class="format-label" role="button" aria-label="切换总结方式">${label}</summary>
                <div class="copy-option-menu format-menu">${formatChoices(current)}</div>
            </details>`;
        }
        return `<div class="summary-formats format-settings" role="group" aria-label="总结方式">
            <div class="format-caption">总结方式<span>悬停查看同一视频的总结</span></div>
            <div class="format-options">${summaryFormats.map(([key, label]) =>
                `<button type="button" data-action="summary-format" data-format="${key}" aria-pressed="${key === current}"
                    aria-label="${label}" aria-describedby="format-preview-${key}" ${disabled ? "disabled" : ""}>${label}</button>`
            ).join("")}</div>
            ${summaryFormats.map(([key, label]) => `
                <div class="format-preview" id="format-preview-${key}" role="tooltip" popover="manual">
                    <div class="format-preview-head"><strong>${label}<span class="format-example">示例</span></strong><span>总结预览</span></div>
                    <div class="format-preview-body">
                        <div class="format-preview-video"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="2" y="5" width="20" height="15" rx="4"/><path d="M10 9l5 3.5-5 3.5z" fill="currentColor"/></svg>一加 140W 三口充电器评测与拆解</div>
                        <div class="format-preview-text"></div>
                    </div>
                </div>`).join("")}</div>`;
    }

    function bindSummaryPreviews(root) {
        const group = root.querySelector(".format-settings");
        if (!group || group.dataset.bound) return;
        group.dataset.bound = "true";
        let timer;
        const close = () => {
            clearTimeout(timer);
            group.querySelector(".format-preview:popover-open")?.hidePopover();
        };
        const leave = () => { timer = setTimeout(close, 180); };
        for (const button of group.querySelectorAll(".format-options > button")) {
            const card = group.querySelector("#" + button.getAttribute("aria-describedby"));
            const show = () => {
                clearTimeout(timer);
                if (button.disabled || card.matches(":popover-open")) return;
                close();
                const text = card.querySelector(".format-preview-text");
                if (!text.hasChildNodes()) {
                    text.innerHTML = globalThis.MarkdownRenderer.render(summaryPreviews[button.dataset.format])
                        .replace(/〔#(\d+)〕/g, '<sup>[$1]</sup>');
                }
                const box = button.parentElement.getBoundingClientRect();
                const below = innerHeight - box.bottom - 16;
                const above = box.top - 16;
                card.style.width = Math.min(376, innerWidth - 16) + "px";
                card.style.maxHeight = Math.max(0, Math.min(480, Math.max(above, below))) + "px";
                card.showPopover();
                const body = card.querySelector(".format-preview-body");
                body.scrollTop = 0;
                card.querySelector(".format-preview-head > span").textContent =
                    body.scrollHeight > body.clientHeight ? "可滚动阅读" : "总结预览";
                const { width, height } = card.getBoundingClientRect();
                const left = box.left + (box.width - width) / 2;
                card.style.left = Math.max(8, Math.min(left, innerWidth - width - 8)) + "px";
                card.style.top = (below >= height || below >= above ? box.bottom + 8 : box.top - height - 8) + "px";
            };
            button.onpointerenter = button.onfocus = show;
            button.onpointerleave = card.onpointerleave = leave;
            card.onpointerenter = () => clearTimeout(timer);
            button.onblur = button.onclick = close;
            button.onkeydown = event => { if (event.key === "Escape") close(); };
        }
        group.closest(".settings-scroll-body")?.addEventListener("scroll", () => {
            const card = group.querySelector(".format-preview:popover-open");
            if (!card) return;
            const button = group.querySelector(`[aria-describedby="${card.id}"]`);
            if (!button.matches(":hover, :focus-visible")) close();
        }, { passive: true });
    }

    function trackSummaryAction(state, surface, eventName, metadata = {}) {
        const prompt = pagePrompt(state);
        const detail = normalizePromptSettingsState(prompt).guided.detail;
        chrome.runtime.sendMessage({
            action: "REPORT_USAGE_EVENT", tabId: state.tabId,
            payload: { eventName, featureName: "summary", status: "success",
                bvid: state.tabState?.activeBvid || state.cache?.bvid || "",
                metadata: { surface, summary_format: summaryFormat(prompt), summary_detail: detail, ...metadata } }
        }).catch(() => {});
    }

    let lastFeedback;
    function bindSummaryFeedback(root, state, surface, status) {
        const card = root.querySelector(".summary-card-fixed");
        const cache = state.cache;
        if (!card || !cache?.summary?.trim() || status === "processing" || !card.querySelector(".summary-result-text")) {
            card?.querySelector(".summary-feedback")?.remove();
            card?.querySelector(".summary-questions")?.remove();
            return;
        }
        if (!card.querySelector(".summary-questions")) {
            const questions = document.createElement("div");
            questions.className = "summary-questions";
            questions.innerHTML = `<span>快捷提问</span>
                <button type="button" data-question="请用通俗的话解释视频中的关键术语，结合原片举例，并标明哪些解释是补充知识。">术语解释</button>
                <button type="button" data-question="视频里最重要的结论有哪些依据？请结合原文说明。">结论依据</button>
                <button type="button" data-question="视频中哪些地方容易误解？请结合具体例子讲清楚。">易错点</button>`;
            questions.onclick = event => {
                const question = event.target.dataset.question;
                if (!question) return;
                const scope = questions.getRootNode();
                scope.querySelector('[data-nav="chat"]')?.click();
                const input = scope.querySelector("#chat-input");
                if (!input) return;
                input.value = input.value.trim() ? input.value + "\n" + question : question;
                input.dispatchEvent(new Event("input", { bubbles: true }));
                input.focus();
            };
            card.append(questions);
        }
        const format = cache.summaryFormat || summaryFormat(pagePrompt(state));
        const key = JSON.stringify([cache.bvid, cache.cid, format, cache.summaryUpdatedAt, cache.summary]);
        if (lastFeedback?.key === key) {
            if (lastFeedback.row.parentNode !== card) card.append(lastFeedback.row);
            return;
        }
        card.querySelector(".summary-feedback")?.remove();
        const row = document.createElement("div");
        row.className = "summary-feedback";
        row.setAttribute("aria-live", "polite");
        card.append(row);
        lastFeedback = { key, row };
        const revision = crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))
            .then(buffer => Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, "0")).join(""));
        const question = () => {
            row.innerHTML = `<span>这份总结有帮助吗？</span><button type="button" data-vote="helpful">有帮助</button>
                <button type="button" data-vote="negative">没帮助</button>`;
        };
        const thanks = () => { row.textContent = "谢谢你的反馈！"; };
        question();
        revision.then(id => chrome.runtime.sendMessage({ action: "SUMMARY_FEEDBACK_STATUS", revision: id }))
            .then(result => { if (result?.sent) thanks(); }).catch(() => {});
        row.onclick = async event => {
            event.stopPropagation();
            const vote = event.target.dataset.vote;
            if (!vote) return;
            if (vote === "cancel") return question();
            if (vote === "negative") {
                row.innerHTML = `<select aria-label="总结没帮助的原因（选填）">
                    <option value="">原因（选填）</option><option value="missing">遗漏重点</option>
                    <option value="facts">存在事实错误</option><option value="repetitive">内容重复</option>
                    <option value="brief">太简略</option><option value="long">太长</option>
                    <option value="structure">结构混乱</option><option value="style">不符合所选风格</option>
                    <option value="terms">公式或术语错误</option><option value="references">引用不准确</option>
                    </select><button type="button" data-vote="unhelpful">提交</button>
                    <button type="button" data-vote="cancel">取消</button>`;
                row.querySelector("select").focus();
                return;
            }
            const controls = row.querySelectorAll("button, select");
            controls.forEach(control => { control.disabled = true; });
            row.querySelector("[role=alert]")?.remove();
            try {
                const result = await chrome.runtime.sendMessage({ action: "SUMMARY_FEEDBACK", revision: await revision,
                    format, surface, rating: vote, reason: row.querySelector("select")?.value || "" });
                if (result?.sent) return thanks();
                if (result?.reason === "technical_data_permission_denied") {
                    row.textContent = "未授权技术数据收集，反馈未发送。";
                    return;
                }
            } catch {}
            controls.forEach(control => { control.disabled = false; });
            const error = document.createElement("span");
            error.setAttribute("role", "alert");
            error.textContent = "反馈发送失败，请重试。";
            row.append(error);
        };
    }

    function markSummaryFormat(group, format) {
        group?.querySelectorAll("button[data-format]").forEach(button => {
            button.setAttribute("aria-pressed", String(button.dataset.format === format));
        });
    }

    async function chooseSummaryFormat(state, surface, button, identity, saveSetting) {
        const format = button.dataset.format;
        const menu = button.closest(".summary-generation-options");
        if (menu) menu.open = false;
        if (button.getAttribute("aria-pressed") === "true" || state.switchingFormat) return;
        const group = button.closest(".format-settings");
        const previous = summaryFormat(group ? state.settings?.promptSettings : pagePrompt(state));
        state.switchingFormat = true;
        try {
            let result;
            if (group) {
                markSummaryFormat(group, format);
                if (await saveSetting() === false) throw new Error("总结方式保存失败");
            } else {
                result = await queueSettingsSave(() => chrome.runtime.sendMessage({
                    action: "SET_SUMMARY_FORMAT", format, tabId: state.tabId, ...identity
                }));
                if (!result?.ok) throw new Error(result?.error || "切换总结方式失败");
            }
            trackSummaryAction(state, surface, "summary_format_selected", {
                summary_format: format, previous_format: previous, entry: group ? "settings" : "summary",
                ...(group ? {} : { cache_hit: !!result.cache?.summary })
            });
            return result;
        } catch (error) {
            markSummaryFormat(group, previous);
            throw error;
        } finally {
            state.switchingFormat = false;
        }
    }

    function placeMimoRegionField(root, { provider, asrProvider }) {
        const field = root?.querySelector("[data-mimo-region-field]");
        if (!field) return;
        const slot = root.querySelector(asrProvider === "mimo"
            ? '[data-mimo-region-slot="asr"]'
            : '[data-mimo-region-slot="main"]');
        if (slot && slot.nextElementSibling !== field) slot.after(field);
        field.classList.toggle("settings-hidden", provider !== "mimo" && asrProvider !== "mimo");
    }

    // Background updates can replace an open menu between pointer down and selection.
    function preserveSummaryMenu(root, render) {
        const open = root.querySelector("details.summary-generation-options[open]");
        render();
        if (!open || open.isConnected) return;
        const next = root.querySelector("details.summary-generation-options");
        if (next && next.className === open.className) next.open = true;
    }

    function renderSummaryGenerationControl(preference, { disabled = false, prompt } = {}) {
        const current = summaryFormat(prompt);
        const summaryOnly = preference === "summary";
        const currentLabel = summaryOnly ? "仅生成总结" : "生成总结和分段";
        const arrow = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>';
        return `<div class="summary-generation">
            <button type="button" class="action-btn summary-generation-primary" data-action="run-summary" data-summary-mode="${summaryOnly ? "summary" : "combined"}" ${disabled ? "disabled" : ""}>${disabled ? "生成中…" : currentLabel}</button>
            ${disabled ? `<div class="summary-generation-options">
                <button class="action-btn summary-generation-trigger" type="button" aria-label="选择生成内容" disabled>${arrow}</button>
            </div>` : `<details class="summary-generation-options">
                <summary class="action-btn summary-generation-trigger" role="button" aria-label="选择生成内容" title="选择生成内容">${arrow}</summary>
                <div class="copy-option-menu summary-generation-dropdown format-menu">
                    ${current === "custom" ? "" : `<small>总结方式</small>${formatChoices(current)}<small>生成内容</small>`}
                    <button type="button" data-action="run-summary" data-summary-mode="combined" aria-pressed="${!summaryOnly}">生成总结和分段</button>
                    <button type="button" data-action="run-summary" data-summary-mode="summary" aria-pressed="${summaryOnly}">仅生成总结</button>
                </div>
            </details>`}
        </div>`;
    }

    function renderSegmentTitleOptions(mode) {
        return `<option value="controls">跟随控制栏</option>
            <option value="hover" ${mode === "hover" ? "selected" : ""}>仅悬停显示</option>
            <option value="off" ${mode === "off" ? "selected" : ""}>关闭</option>`;
    }

    function renderSettingsNavigation() {
        return `<nav class="settings-navigation" aria-label="设置分组">
            <button type="button" data-settings-jump="model" aria-current="location">模型</button>
            <button type="button" data-settings-jump="asr">转录</button>
            <button type="button" data-settings-jump="display">显示</button>
            <button type="button" data-settings-jump="personal">个性化</button>
            <button type="button" data-settings-jump="more">更多</button>
        </nav>`;
    }

    let modelScopeTest;

    function bindModelScopeTest(scrollBody) {
        const key = scrollBody.querySelector("#settings-api-key, #setting-api-key");
        if (!key) return;
        const provider = scrollBody.querySelector("#setting-provider");
        const model = scrollBody.querySelector("#settings-provider-model, #setting-model-select");
        const customModel = scrollBody.querySelector("#settings-provider-custom-model, #setting-model");
        const row = document.createElement("div");
        row.className = "settings-provider-row";
        row.innerHTML = `<span class="settings-provider-url" role="status"></span>
            <button type="button" class="panel-btn ghost">测试连接</button>`;
        key.closest(".settings-secret-field").nextElementSibling.after(row);
        const status = row.querySelector("[role=status]");
        const button = row.querySelector("button");
        const selectedModel = () => model?.value && model.value !== "custom" ? model.value : customModel?.value.trim();
        const update = () => {
            const selected = provider?.value || scrollBody.querySelector("#settings-provider-select .custom-option.selected")?.dataset.value;
            row.classList.toggle("settings-hidden", selected !== "modelscope");
            if (selected !== "modelscope" || modelScopeTest?.apiKey !== key.value.trim() || modelScopeTest?.model !== selectedModel()) {
                modelScopeTest = null;
            }
            button.disabled = !!modelScopeTest?.pending;
            status.textContent = modelScopeTest?.message || "测试会调用当前模型一次，可能消耗额度。";
        };
        provider?.addEventListener("change", update);
        key.addEventListener("input", update);
        model?.addEventListener("change", update);
        customModel?.addEventListener("input", update);
        update();
        if (modelScopeTest) modelScopeTest.update = update;
        button.addEventListener("click", async () => {
            const apiKey = key.value.trim();
            const model = selectedModel();
            if (!apiKey || !model) {
                status.textContent = apiKey ? "请先选择或填写模型。" : "请先填写 ModelScope API Key。";
                return;
            }
            const test = { apiKey, model, pending: true, message: "正在测试当前模型…", update };
            modelScopeTest = test;
            update();
            try {
                const result = await chrome.runtime.sendMessage({ action: "TEST_MODELSCOPE_CONNECTION", apiKey, model });
                test.message = result?.message || "测试失败，请重新打开设置后再试。";
            } catch {
                test.message = "无法连接扩展后台，请刷新页面后重试。";
            } finally {
                test.pending = false;
                if (modelScopeTest === test) test.update();
            }
        });
    }

    function bindSettingsNavigation(scrollBody) {
        const nav = scrollBody.previousElementSibling;
        if (nav.onclick) return;
        bindModelScopeTest(scrollBody);
        const grid = scrollBody.querySelector(".settings-grid");
        const buttons = Array.from(nav.querySelectorAll("[data-settings-jump]"));
        const sections = Array.from(scrollBody.querySelectorAll("[data-settings-section]"));
        const setCurrent = (section) => {
            const button = buttons.find(item => item.dataset.settingsJump === section.dataset.settingsSection);
            const previous = nav.querySelector("[aria-current]");
            if (button === previous) return;
            previous?.removeAttribute("aria-current");
            button.setAttribute("aria-current", "location");
            const bounds = nav.getBoundingClientRect();
            const item = button.getBoundingClientRect();
            if (item.left < bounds.left) nav.scrollLeft += item.left - bounds.left - 4;
            if (item.right > bounds.right) nav.scrollLeft += item.right - bounds.right + 4;
        };
        const updateCurrent = () => {
            if (!scrollBody.clientHeight) return;
            const top = scrollBody.getBoundingClientRect().top;
            setCurrent(sections.findLast(section =>
                section.getBoundingClientRect().top <= top + 2
            ) || sections[0]);
        };
        nav.onclick = (event) => {
            const button = event.target.closest("[data-settings-jump]");
            if (!button) return;
            const section = sections.find(item => item.dataset.settingsSection === button.dataset.settingsJump);
            scrollBody.scrollTop += section.getBoundingClientRect().top - scrollBody.getBoundingClientRect().top;
            section.focus({ preventScroll: true });
            updateCurrent();
        };
        scrollBody.onscroll = updateCurrent;
        // Leave enough scroll range for the final heading even in a tall side panel.
        const spacer = document.createElement("div");
        scrollBody.append(spacer);
        const fitLastSection = () => {
            const lastHeight = grid.getBoundingClientRect().bottom - sections.at(-1).getBoundingClientRect().top;
            spacer.style.height = `${Math.max(0, Math.ceil(scrollBody.clientHeight - lastHeight))}px`;
            updateCurrent();
        };
        const observer = new ResizeObserver(fitLastSection);
        observer.observe(grid);
        observer.observe(scrollBody);
        fitLastSection();
    }

    let customProviderDraft;

    function getCustomProviderDraft(settings) {
        if (!customProviderDraft?.dirty) {
            const baseUrl = String(settings.customBaseUrl || "");
            customProviderDraft = {
                baseUrl,
                origin: String(settings.customHeadersOrigin || ""),
                rows: (Array.isArray(settings.customHeaders) ? settings.customHeaders : []).map(header => ({ ...header })),
                open: !baseUrl || customProviderDraft?.open === true,
                dirty: false
            };
        }
        return customProviderDraft;
    }

    function customProviderOrigin(value, normalizeBaseUrl) {
        try {
            return new URL(normalizeBaseUrl(value)).origin;
        } catch (_) {
            return "";
        }
    }

    function renderCustomHeadersEditor() {
        return `<div class="custom-headers-editor" data-custom-header-editor>
            <label>自定义请求头</label>
            <small class="custom-headers-hint">仅在服务商要求时填写，保存后仅对当前域名生效。值填 {{sessionId}} 可自动生成会话 ID。</small>
            <div data-custom-header-rows></div>
            <button type="button" class="panel-btn ghost" data-custom-header-add>＋ 添加请求头</button>
            <small role="status" data-custom-header-status></small>
        </div>`;
    }

    function bindCustomProviderEditor(details, baseInput, draft, normalizeBaseUrl, onSave) {
        if (!details || !baseInput) return;
        const editor = details.querySelector("[data-custom-header-editor]");
        const rows = editor.querySelector("[data-custom-header-rows]");
        const add = editor.querySelector("[data-custom-header-add]");
        const status = editor.querySelector("[data-custom-header-status]");
        const origin = () => customProviderOrigin(draft.baseUrl, normalizeBaseUrl);
        const matches = () => !!origin() && draft.origin === origin();
        const isComplete = () => draft.rows.every(row => row.name.trim() && row.value !== "");
        function updateStatus() {
            status.textContent = !origin() ? "请先填写有效的 Base URL。"
                : !matches() && draft.rows.length ? "域名已变化，旧请求头不会发送至新域名。"
                : matches() && !isComplete() ? "请填写请求头名称和值。" : "";
            add.disabled = !origin();
        }
        function renderRows() {
            rows.replaceChildren();
            if (matches()) {
                draft.rows.forEach((row, index) => {
                    const line = document.createElement("div");
                    line.className = "custom-header-row";
                    line.dataset.customHeaderRow = "";
                    line.innerHTML = `<input type="text" aria-label="请求头名称" placeholder="名称" autocomplete="off" data-manual-save="true" data-custom-header-name>
                        <input type="password" aria-label="请求头值" placeholder="值" autocomplete="off" data-manual-save="true" data-custom-header-value>
                        <button type="button" class="panel-btn ghost" aria-label="移除请求头" data-custom-header-remove>×</button>`;
                    const name = line.querySelector("[data-custom-header-name]");
                    const value = line.querySelector("[data-custom-header-value]");
                    name.value = row.name;
                    value.value = row.value;
                    const update = event => {
                        if (event.isComposing) return;
                        row.name = name.value;
                        row.value = value.value;
                        draft.dirty = true;
                        updateStatus();
                        if (isComplete()) onSave();
                    };
                    for (const input of [name, value]) {
                        input.addEventListener("input", update);
                        input.addEventListener("compositionend", update);
                    }
                    line.querySelector("[data-custom-header-remove]").onclick = () => {
                        draft.rows.splice(index, 1);
                        draft.dirty = true;
                        renderRows();
                        if (isComplete()) onSave();
                    };
                    rows.append(line);
                });
            }
            updateStatus();
        }
        baseInput.addEventListener("input", () => {
            const before = origin();
            draft.baseUrl = baseInput.value;
            draft.dirty = true;
            if (before !== origin()) renderRows();
        });
        details.addEventListener("toggle", () => { draft.open = details.open; });
        add.onclick = () => {
            if (!origin()) return;
            if (!matches()) {
                draft.origin = origin();
                draft.rows = [];
            }
            draft.rows.push({ name: "", value: "" });
            draft.dirty = true;
            renderRows();
            rows.lastElementChild?.querySelector("[data-custom-header-name]")?.focus();
        };
        renderRows();
    }

    function readCustomHeaderSettings(baseUrl, normalizeBaseUrl) {
        const origin = customProviderOrigin(baseUrl, normalizeBaseUrl);
        const rows = origin && origin === customProviderDraft?.origin ? customProviderDraft.rows : [];
        if (rows.some(row => !row.name.trim() || row.value === "")) {
            throw new Error("请填写请求头名称和值。");
        }
        return {
            customHeaders: rows.map(row => ({ name: row.name.trim(), value: row.value })),
            customHeadersOrigin: rows.length ? origin : ""
        };
    }

    function customProviderSettingsSaved(settings, normalizeBaseUrl) {
        if (settings.provider !== "custom" || !customProviderDraft) return;
        try {
            const draft = customProviderDraft;
            const current = readCustomHeaderSettings(draft.baseUrl, normalizeBaseUrl);
            if (normalizeBaseUrl(draft.baseUrl) !== settings.customBaseUrl
                || JSON.stringify(current.customHeaders) !== JSON.stringify(settings.customHeaders)
                || current.customHeadersOrigin !== settings.customHeadersOrigin) return;
            draft.dirty = false;
            if (draft.origin !== settings.customHeadersOrigin && !settings.customHeaders.length) {
                draft.origin = "";
                draft.rows = [];
            }
        } catch (_) {}
    }

    let settingsWrite = Promise.resolve();
    function queueSettingsSave(write) {
        settingsWrite = settingsWrite.then(write, write);
        return settingsWrite;
    }

    const providerModelPresets = {
        modelscope: [
            "Qwen/Qwen3.8-Flash-Next",
            "Qwen/Qwen3.8-27B",
            "Qwen/Qwen3.5-397B-A17B",
            "Qwen/Qwen3.5-122B-A10B",
            "Qwen/Qwen3.5-35B-A3B",
            "Qwen/Qwen3.5-27B",
            "deepseek-ai/DeepSeek-V4.1-Flash-1017",
            "deepseek-ai/DeepSeek-V4-Pro-0813",
            "Qwen/Qwen4-35B-A3B"
        ],
        zhipu: [
            "glm-5.3",
            "glm-5.3-flash",
            "glm-5.2",
            "glm-5-turbo",
            "glm-5.1",
            "glm-5",
            "glm-4.7",
            "glm-4.6",
            "glm-4.5"
        ],
        gemini: [
            "gemini-3.8-flash",
            "gemini-3.6-flash",
            "gemini-3.5-flash-lite",
            "gemini-3.1-pro-preview",
            "gemini-3-flash-preview",
            "gemini-2.5-flash-lite"
        ],
        openai: [
            "gpt-6.2-sol",
            "gpt-6.2-astra",
            "gpt-6.1-sol",
            "gpt-6.1-terra",
            "gpt-6-astra",
            "gpt-6-luna",
            "gpt-5.6",
            "gpt-5.6-terra",
            "gpt-5.6-luna",
            "gpt-5.5",
            "gpt-5.4",
            "gpt-5.4-mini",
            "gpt-5.2"
        ],
        openrouter: [
            "openrouter/auto",
            "openrouter/free",
            "~openai/gpt-latest",
            "~openai/gpt-mini-latest",
            "openai/gpt-6.2-sol",
            "openai/gpt-6.1-sol",
            "openai/gpt-6-astra",
            "openai/gpt-6-luna",
            "openai/gpt-5.5",
            "openai/gpt-chat-latest",
            "~anthropic/claude-sonnet-latest",
            "anthropic/claude-sonnet-5.5",
            "anthropic/claude-opus-5.5",
            "anthropic/claude-opus-4.7",
            "~google/gemini-pro-latest",
            "~google/gemini-flash-latest",
            "google/gemini-4-neon",
            "google/gemini-3.8-flash",
            "qwen/qwen3.7-max",
            "deepseek/deepseek-v4-pro",
            "deepseek/deepseek-v3.2",
            "moonshotai/kimi-k3",
            "moonshotai/kimi-k3.1-pro",
            "z-ai/glm-5.2",
            "z-ai/glm-5.1",
            "x-ai/grok-4.3",
            "x-ai/grok-build-0.1"
        ],
        deepseek: [
            "deepseek-flash",
            "deepseek-v4-pro"
        ],
        kimi: [
            "kimi-k3"
        ],
        mimo: [
            "mimo-v2.6-flash",
            "mimo-v2.6-pro"
        ],
        claude: [
            "claude-sonnet-5-5",
            "claude-opus-5-5",
            "claude-haiku-5-5",
            "claude-fable-5-2",
            "claude-sonnet-4-6",
            "claude-opus-4-5",
            "claude-haiku-4-5"
        ]
    };

    function readCustomAsr(root, prefix, normalize) {
        const value = field => root.querySelector(`#${prefix}-custom-asr-${field}`)?.value.trim() || "";
        const customAsrBaseUrl = normalize(value("base-url"));
        if (customAsrBaseUrl) {
            const url = new URL(customAsrBaseUrl);
            if (url.username || url.password || url.search || url.hash || /\/(?:models|audio\/transcriptions)\/*$/i.test(url.pathname)) {
                throw new Error("转录 Base URL 只填基础地址，不要包含凭据、参数或接口路径");
            }
        }
        return { customAsrBaseUrl, customAsrModel: value("model"), customAsrApiKey: value("key") };
    }

    function renderCustomAsr(prefix, settings, escapeHtml, secretField) {
        const id = prefix + "-custom-asr";
        const action = prefix === "setting" ? "authorize-custom-asr-origin" : "settings-authorize-custom-asr-origin";
        return `<div class="field"><label for="${id}-base-url">Base URL</label>
            <input id="${id}-base-url" type="text" value="${escapeHtml(settings.customAsrBaseUrl || "")}" placeholder="http://localhost:8000/v1"></div>
            <button type="button" class="panel-btn ghost" data-action="${action}">授权当前域名</button>
            <div class="field"><label>API Key（可选）</label>
            ${secretField(id + "-key", settings.customAsrApiKey || "", "本地免密服务可留空")}</div>
            <div class="field"><label for="${id}-model">ASR 模型</label>
            <input id="${id}-model" type="text" value="${escapeHtml(settings.customAsrModel || "")}" placeholder="例如 whisper-1"></div>
            <small>音频将发送到此地址的 /audio/transcriptions。使用 JSON 文本结果，无时间戳。更改地址会清空密钥。</small>`;
    }

    const BUILTIN_ANNOUNCEMENTS = Object.freeze([Object.freeze({
        key: "modelscope_magicube_2026_08",
        title: "ModelScope 免费额度机制更新",
        summary: "ModelScope 免费额度机制更新，点击查看",
        content: "modelscope目前更新了调用机制，取消了每天自动刷新的调用额度，而是改为魔粒兑换免费额度，每日登录赠送200魔粒（约等于200次调用），如您频繁出现额度不足的提示，请登录 ModelScope 个人中心即可刷新每日免费调用额度，祝调用愉快！",
        linkUrl: "https://modelscope.cn/my/overview",
        linkLabel: "前往 ModelScope",
        showBanner: true,
        publishedAt: "2026-08-08T00:00:00+08:00",
        updatedAt: "2026-08-08T00:00:00+08:00"
    })]);

    globalThis.BilitatoContentSettings = {
        BUILTIN_ANNOUNCEMENTS,
        readCustomAsr,
        renderCustomAsr,
        providerModelPresets,
        DEFAULT_PROMPT_SETTINGS,
        TASK_PROMPTS_DEFAULT,
        normalizePromptSettingsState,
        summaryFormat,
        pagePrompt,
        renderSummaryFormats,
        bindSummaryPreviews,
        trackSummaryAction,
        bindSummaryFeedback,
        chooseSummaryFormat,
        markSummaryFormat,
        placeMimoRegionField,
        preserveSummaryMenu,
        renderSummaryGenerationControl,
        renderSettingsNavigation,
        renderSegmentTitleOptions,
        bindSettingsNavigation,
        queueSettingsSave,
        getCustomProviderDraft,
        renderCustomHeadersEditor,
        bindCustomProviderEditor,
        readCustomHeaderSettings,
        customProviderSettingsSaved
    };
})();

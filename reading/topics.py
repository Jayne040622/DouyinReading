"""Local topic vocabulary and evidence scoring for the reading library."""

import re
from enum import StrEnum
from unicodedata import normalize


class Category(StrEnum):
    AI = "AI 与智能体"
    PRODUCT = "产品与设计"
    CODE = "编程与工具"
    LEARNING = "知识管理与学习"
    CAREER = "求职与职场"
    FINANCE = "投资与量化"
    BUSINESS = "商业与增长"
    MEDIA = "创作与媒体"
    LIFE = "生活与兴趣"
    OTHER = "其他"


# The same tag can be supported by established names and direct synonyms.
# Use phrases that identify a topic on their own, including in source captions.
VOCABULARY = {
    Category.AI: {
        "智能体": ("智能体", "AI Agent", "AI助手", "AI 助手", "Agent 工作流"),
        "多智能体": ("多智能体", "多 Agent", "多代理", "multi-agent"),
        "大语言模型": ("大语言模型", "语言模型", "大模型", "LLM"),
        "模型评测": ("模型评测", "模型评估", "评测集", "评测数据", "AI评测", "LLM eval", "坏例回流"),
        "提示词": ("提示词", "系统提示", "prompt engineering", "system prompt"),
        "上下文工程": ("上下文工程", "context engineering", "上下文窗口", "上下文管理"),
        "智能体记忆": ("智能体记忆", "Agent 记忆", "AI 记忆", "长期记忆", "记忆系统", "项目记忆", "会话记忆"),
        "工具调用": ("工具调用", "函数调用", "function calling", "tool calling", "后端操作"),
        "MCP": ("MCP", "Model Context Protocol"),
        "RAG": ("RAG", "检索增强生成", "检索增强"),
        "向量检索": ("向量检索", "向量数据库", "向量搜索", "embedding 检索"),
        "模型微调": ("模型微调", "fine-tuning", "LoRA", "监督微调"),
        "本地推理": ("本地推理", "本地模型", "模型部署", "模型量化", "Ollama", "llama.cpp", "KV 缓存"),
        "多模态": ("多模态", "视觉语言模型", "vision-language model"),
        "Text-to-SQL": ("Text-to-SQL", "Text2SQL", "自然语言取数", "自然语言转 SQL", "智能取数"),
        "Agent Skills": ("Agent Skills", "SKILL.md", "Claude Skills", "Codex Skills"),
        "工作流自动化": ("工作流自动化", "自动化工作流", "AI 工作流", "自动化编排", "定时流程"),
        "意图识别": ("意图识别", "多意图", "意图分类", "槽位抽取", "意图抽取"),
        "模型选型": ("模型选型", "模型选择", "挑选模型", "按硬件选择模型"),
        "桌面自动化": ("桌面自动化", "桌面操作", "Computer Use", "桌面操控"),
        "Claude": ("Claude",),
        "ChatGPT": ("ChatGPT",),
        "Gemini": ("Gemini",),
        "DeepSeek": ("DeepSeek",),
        "OpenClaw": ("OpenClaw",),
        "n8n": ("n8n",),
        "Coze": ("Coze", "扣子工作流", "扣子智能体"),
    },
    Category.PRODUCT: {
        "产品需求": ("产品需求", "需求文档", "产品方案", "PRD", "需求拆解", "需求评审", "需求定义"),
        "产品评审": ("产品评审", "设计评审", "交互评审", "界面评审"),
        "用户研究": ("用户研究", "用户访谈", "用户画像", "用户痛点", "可用性测试"),
        "用户旅程": ("用户旅程", "服务蓝图", "旅程地图"),
        "交互设计": ("交互设计", "交互细节", "界面交互", "微交互", "交互反馈", "网页交互", "鼠标轨迹"),
        "界面设计": ("界面设计", "页面设计", "界面布局", "视觉设计", "UI 设计", "UI设计", "UI/UX", "页面布局", "网站设计", "页面风格", "视觉层级"),
        "原型设计": ("产品原型", "设计原型", "交互原型", "产品小样", "原型验证"),
        "设计系统": ("设计系统", "组件库", "设计规范", "设计语言", "design tokens", "design system"),
        "Figma": ("Figma",),
        "界面动效": ("界面动效", "交互动效", "过渡动画", "加载动效", "液态玻璃", "弹簧动效"),
        "响应式设计": ("响应式布局", "响应式设计", "移动端适配", "断点布局"),
        "数据可视化": ("数据可视化", "数据看板", "仪表板", "dashboard"),
        "设计审计": ("设计审计", "设计走查", "界面审计", "UI 审计", "设计验收"),
        "界面文案": ("界面文案", "界面文字", "UX writing", "微文案", "按钮文案"),
        "可访问性": ("可访问性", "辅助功能", "无障碍设计", "a11y", "键盘导航"),
        "产品迭代": ("产品迭代", "功能迭代", "体验优化", "可用性反馈", "用户反馈"),
        "视觉方向": ("视觉方向", "主视觉", "视觉稿", "风格稿", "低饱和配色"),
        "设计参考": ("设计参考", "设计灵感", "界面参考", "设计模板"),
        "悬停交互": ("悬停菜单", "悬停交互", "悬停延迟", "鼠标悬停"),
    },
    Category.CODE: {
        "AI 编程": ("AI 编程", "AI编程", "Vibe Coding", "编程助手", "代码生成", "生成代码", "代码助手"),
        "Claude Code": ("Claude Code",),
        "Codex": ("Codex",),
        "Cursor": ("Cursor",),
        "Git": ("Git", "GitHub", "git worktree", "工作树"),
        "代码审查": ("代码审查", "代码评审", "Code Review", "代码复核"),
        "自动化测试": ("回归测试", "自动化测试", "单元测试", "集成测试", "测试用例", "端到端测试", "功能回归", "回归验证"),
        "前端开发": ("前端开发", "网页开发", "前端框架", "前端组件", "前端工程"),
        "API 集成": ("API 集成", "接 API", "调用 API", "接口对接", "接口集成"),
        "命令行": ("命令行", "CLI", "终端命令", "shell 脚本"),
        "浏览器自动化": ("浏览器自动化", "网页自动化", "Playwright", "Selenium", "OpenCLI"),
        "Python": ("Python",),
        "pandas": ("pandas",),
        "NumPy": ("NumPy",),
        "前端框架": ("React", "Vue", "Svelte", "Next.js", "Tailwind"),
        "数据库": ("数据库", "SQLite", "PostgreSQL", "MySQL"),
        "部署运维": ("部署运维", "容器部署", "Docker", "Kubernetes", "systemd", "Vercel", "CI/CD", "健康检查", "发布部署", "上线前确认", "本地部署", "本地安装"),
        "性能优化": ("性能优化", "性能分析", "性能测试", "内存占用", "性能瓶颈", "延迟优化"),
        "脚本管理": ("脚本管理器", "Tampermonkey", "Violentmonkey", "油猴脚本", "用户脚本"),
        "并行开发": ("并行开发", "并行实现", "任务编排", "任务依赖", "多 Agent 协作"),
        "环境隔离": ("环境隔离", "隔离生产环境", "隔离测试环境", "测试数据隔离", "本地沙箱"),
        "技术文档": ("技术文档", "开发规范", "工程规则", "仓库规则", "AGENTS.md"),
        "配置管理": ("配置管理", "YAML", "配置文件", "项目配置", "环境变量"),
        "局域网": ("局域网", "家庭服务器", "局域网访问", "NAS"),
        "边界校验": ("边界校验", "边界验证", "输入校验", "schema 校验"),
        "缺陷定位": ("缺陷定位", "定位 Bug", "定位报错", "未定义变量", "最小复现"),
    },
    Category.LEARNING: {
        "个人知识库": ("个人知识库", "知识管理", "知识卡", "知识沉淀", "收藏整理", "第二大脑", "整理笔记", "笔记整理"),
        "知识检索": ("知识检索", "知识库检索", "笔记检索", "知识召回", "知识索引", "主题索引", "图谱索引", "可查询的目录"),
        "Obsidian": ("Obsidian",),
        "Notion": ("Notion",),
        "学习方法": ("学习方法", "学习计划", "主动回忆", "间隔重复", "费曼学习", "错题复盘"),
        "课程管理": ("课表", "课程表", "课程管理", "教务日历"),
        "读书笔记": ("读书笔记", "阅读笔记", "文献笔记", "文献管理", "Zotero"),
        "学术写作": ("学术写作", "文献综述", "论文写作", "文献核对", "核对文献", "引用规范"),
        "资料归档": ("资料归档", "素材归档", "收藏归档", "笔记归档", "来源笔记", "网页摘录", "保存原始来源"),
        "项目复盘": ("项目复盘", "项目日志", "复盘记录", "复盘模板", "复盘方法"),
        "英语学习": ("英语学习", "背单词", "英语口语", "英语听力", "雅思", "托福", "英语连读", "英语弱读"),
        "笔记关联": ("笔记关联", "笔记回链", "双向链接", "回链到", "双链笔记"),
        "知识复用": ("知识复用", "方法复用", "知识能否复用", "知识调用"),
        "视频学习": ("视频学习", "视频知识提取", "视频转笔记", "视频笔记"),
    },
    Category.CAREER: {
        "求职规划": ("求职", "找工作", "秋招", "春招", "校招", "招聘计划", "招聘流程", "岗位投递", "目标岗位"),
        "面试准备": ("面试", "模拟面", "面经", "压力面", "群面", "自我介绍"),
        "简历优化": ("简历", "求职经历", "简历模板", "项目经历梳理"),
        "项目讲述": ("项目深挖", "项目面试", "讲项目", "STAR 法则", "项目表达", "项目追问", "项目复盘面试"),
        "职业发展": ("职业发展", "职业规划", "职业路径", "职场成长", "转行", "晋升"),
        "职场沟通": ("职场沟通", "向上管理", "工作汇报", "团队协作", "跨部门沟通", "跨团队协作", "如何汇报"),
        "作品集": ("作品集", "设计作品集", "求职作品"),
        "薪酬谈判": ("薪资谈判", "薪酬谈判", "谈薪", "薪资结构"),
        "岗位匹配": ("岗位匹配", "岗位要求", "岗位职责", "目标职责", "岗位画像", "职位要求", "按 JD", "岗位方向", "目标公司池"),
        "模拟面试": ("模拟面试", "模拟追问", "连续追问", "同题复练", "mock interview"),
        "简历成果表达": ("成果量化", "量化成果", "量化结果", "项目成果表达", "简历量化", "一页简历"),
        "实习求职": ("找实习", "实习岗位", "实习公司", "实习投递", "实习招聘"),
        "行为面试": ("行为面试", "行为题", "情景面试", "行为追问", "优缺点问答"),
        "投递追踪": ("投递清单", "投递跟踪", "投递进度", "分批投递", "投递反馈"),
    },
    Category.FINANCE: {
        "量化交易": ("量化交易", "量化投资", "量化策略", "量化工具", "个人量化", "程序化交易", "交易策略"),
        "策略回测": ("回测", "backtest", "历史结果检验", "模拟交易", "模拟执行"),
        "因子投资": ("因子研究", "单一因子", "多因子", "选股因子", "因子投资", "因子检验", "因子回测", "因子进模型"),
        "行情数据": ("行情数据", "历史行情", "股票池", "K 线", "K线", "在线报价", "行情接口", "网页行情", "交易数据源"),
        "股票投资": ("A 股", "A股", "美股", "股票投资", "选股", "市盈率", "券商"),
        "组合管理": ("投资组合", "资产配置", "仓位管理", "调仓", "持仓管理", "portfolio"),
        "交易风控": ("交易风控", "止损", "止盈", "风险敞口", "最大回撤", "滑点"),
        "技术分析": ("技术分析", "支撑位", "阻力位", "供需区", "趋势交易", "裸K", "price action"),
        "数字资产": ("比特币", "数字资产", "加密货币", "加密交易"),
        "期权交易": ("期权交易", "期权策略", "看涨期权", "看跌期权"),
        "因子数据清洗": ("因子清洗", "因子去极值", "截面标准化", "未来函数", "因子相关性"),
        "交易复盘": ("交易复盘", "盈亏复盘", "股市复盘", "股票复盘"),
        "市场量能": ("市场量能", "成交量", "放量", "缩量", "涨跌分布"),
        "日内交易": ("日内交易", "亚洲盘", "伦敦盘", "开盘区间", "intraday"),
    },
    Category.BUSINESS: {
        "商业模式": ("商业模式", "盈利模式", "订阅定价", "付费转化", "付费意愿", "变现路径"),
        "用户增长": ("用户增长", "增长策略", "获客", "增长漏斗", "新客", "转化漏斗"),
        "增长实验": ("A/B 测试", "A/B测试", "增长实验", "留存实验"),
        "用户留存": ("用户留存", "留存率", "流失率", "复购率", "召回用户"),
        "市场分析": ("市场分析", "市场规模", "市场调研", "市场机会", "竞争格局", "行业报告"),
        "品牌营销": ("品牌营销", "品牌定位", "市场营销", "投放策略", "营销活动"),
        "电商运营": ("电商运营", "店铺运营", "直播带货", "GMV", "选品", "商品转化"),
        "销售流程": ("销售流程", "销售线索", "CRM", "销售转化", "商机管理"),
        "广告投放": ("广告投放", "广告预算", "投放素材", "广告素材", "信息流广告", "投放优化"),
        "转化分析": ("转化分析", "转化指标", "转化率", "ROI 归因", "归因分析"),
    },
    Category.MEDIA: {
        "视频剪辑": ("视频剪辑", "原片剪辑", "剪辑案例", "自动剪辑", "剪映", "Premiere", "CapCut", "剪辑时间线"),
        "视频制作": ("视频制作", "视频脚本", "短视频脚本", "分镜", "镜头调度", "镜头级", "运镜", "口播稿"),
        "字幕制作": ("字幕制作", "语音转录", "机器字幕", "自动字幕", "Whisper", "SRT"),
        "图像生成": ("图像生成", "文生图", "图片生成", "Midjourney", "Stable Diffusion", "ComfyUI", "ImageGen"),
        "视频生成": ("视频生成", "文生视频", "图生视频", "Runway", "可灵", "Sora", "首尾帧", "视频渲染"),
        "视觉特效": ("视觉特效", "动感模糊", "画面合成", "预合成", "混合模式", "After Effects"),
        "角色一致性": ("角色一致性", "角色连贯", "角色保持一致", "画面一致性"),
        "三维设计": ("三维设计", "三维建模", "3D 建模", "Blender", "Three.js", "C4D"),
        "摄影": ("摄影", "拍摄技巧", "相机镜头", "曝光参数", "构图技巧"),
        "图像处理": ("Photoshop", "Camera Raw", "图像锐化", "局部蒙版", "图像合成", "调整锐化"),
        "音频剪辑": ("音频剪辑", "麦霸音效", "静音片段", "降噪处理", "尾音处理"),
        "相机设置": ("相机设置", "测光模式", "手动对焦", "间隔拍摄", "色温设置"),
        "内容运营": ("内容运营", "账号运营", "选题策划", "账号定位", "自媒体运营"),
        "写作": ("写作技巧", "创意写作", "叙事结构", "文章写作", "写作流程", "文案写作"),
    },
    Category.LIFE: {
        "旅行": ("旅行", "旅游", "徒步", "游览路线", "出游攻略", "城市漫步"),
        "园林": ("园林", "水榭", "园林建筑"),
        "烹饪": ("烹饪", "食谱", "菜谱", "下厨房", "空气炸锅", "烤箱", "调味"),
        "运动训练": ("健身", "体能训练", "力量训练", "运动训练", "拉伸", "训练动作"),
        "体态": ("体态", "颈椎", "肩颈", "坐姿", "圆肩", "颈部运动", "颈部拉伸"),
        "亲密关系": ("亲密关系", "伴侣", "同居", "情侣", "恋爱", "伴侣关系", "亲密互动", "分手"),
        "情绪管理": ("情绪管理", "情绪调节", "表达感受", "沟通练习", "心理咨询"),
        "睡眠": ("睡眠", "失眠", "作息", "入睡"),
        "生活收纳": ("收纳", "整理房间", "断舍离", "家居整理"),
        "穿搭": ("穿搭", "配色搭配", "衣橱", "衣服搭配"),
        "美妆": ("美妆", "妆容", "护肤", "化妆"),
        "乐器练习": ("吉他练习", "钢琴练习", "和弦练习", "乐器练习"),
        "动物观察": ("动物观察", "动物园", "饲养员", "观鸟", "野生动物"),
        "游戏攻略": ("游戏攻略", "配装", "防具", "装备搭配", "技能加点"),
        "冲突沟通": ("冲突沟通", "冲突处理", "冲突累积", "安全表达", "冲突修复"),
        "旅途记录": ("旅途照片", "旅行日记", "旅行记录", "旅途见闻"),
    },
}


def _normalized(text: str) -> str:
    return " ".join(normalize("NFKC", text).casefold().split())


def _phrase_pattern(phrase: str) -> str:
    phrase = _normalized(phrase)
    left = r"(?<![a-z0-9])" if re.match(r"[a-z0-9]", phrase) else ""
    right = r"(?![a-z0-9])" if re.search(r"[a-z0-9]$", phrase) else ""
    return f"{left}{re.escape(phrase)}{right}"


PATTERNS = {
    category: {tag: re.compile("|".join(map(_phrase_pattern, phrases))) for tag, phrases in tags.items()}
    for category, tags in VOCABULARY.items()
}
TOOL_TAGS = {"Claude", "ChatGPT", "Gemini", "DeepSeek", "OpenClaw", "n8n", "Coze", "Figma",
             "Claude Code", "Codex", "Cursor", "Obsidian", "Notion"}
CAREER_PURPOSE = re.compile("面试题|面试追问|面试准备|模拟面试|面试复盘|简历投递|投递简历|校招岗位|求职方向")


def suggest(
    title: str = "", summary: str = "", sections: str = "", *,
    source_title: str = "", caption: str = "", excerpt: str = "",
) -> tuple[Category, list[str]] | None:
    # Repeated titles and captions count as one field. Credit the strongest evidence
    # per topic, with a small bonus for corroboration across independent fields.
    fields: dict[str, int] = {}
    for value, weight in ((summary, 6), (title, 5), (sections, 4), (source_title, 3), (caption, 3), (excerpt, 2)):
        value = _normalized(value)
        if value:
            fields.setdefault(value, weight)

    ranks = []
    tags = {}
    for category, patterns in PATTERNS.items():
        scores = []
        tool_scores = []
        for tag, pattern in patterns.items():
            hits = [weight for value, weight in fields.items() if pattern.search(value)]
            if hits:
                score = max(hits) + min(2, len(hits) - 1)
                # Someone can use the same tool for a design, a resume, or a video.
                (tool_scores if tag in TOOL_TAGS else scores).append(score)
                tags[tag] = score
        if scores:
            strengths = sorted(scores, reverse=True)[:3]
            purpose_bonus = 6 if category is Category.CAREER and CAREER_PURPOSE.search(f"{title}\n{summary}") else 0
            ranks.append((sum(strengths) + purpose_bonus + min(2, len(tool_scores)), strengths[0], category))
    if not ranks:
        return None
    ranks.sort(reverse=True)
    score, strongest, category = ranks[0]
    # A single topic needs a summary match or corroboration across other fields.
    if score < 5 or (len(tags) == 1 and strongest < 6) or (len(ranks) > 1 and (score, strongest) == ranks[1][:2]):
        return None
    ranked_tags = sorted(tags, key=lambda tag: (tags[tag], tag in PATTERNS[category]), reverse=True)
    return category, ranked_tags[:4]

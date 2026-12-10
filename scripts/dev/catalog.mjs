export const BASE_YARNS = [
  ["YARN-WHITE-01", "奶白", "JZH-4P-001", 400],
  ["YARN-PINK-02", "粉色", "JZH-4P-002", 420],
  ["YARN-CREAM-03", "米黄", "JZH-4P-003", 400],
  ["YARN-TAN-04", "浅棕", "JZH-4P-004", 400],
  ["YARN-RED-05", "大红", "JZH-4P-005", 420],
  ["YARN-YELLOW-06", "鹅黄", "JZH-4P-006", 400],
  ["YARN-GREEN-07", "浅绿", "JZH-4P-007", 400],
  ["YARN-BLUE-08", "浅蓝", "JZH-4P-008", 400],
  ["YARN-PURPLE-09", "浅紫", "JZH-4P-009", 400],
  ["YARN-GRAY-10", "浅灰", "JZH-4P-010", 400],
  ["YARN-BROWN-11", "深棕", "JZH-4P-011", 400],
  ["YARN-BLACK-12", "黑色", "JZH-4P-012", 400],
];

export const mkPatternSteps = (rows) => rows.map(([rowNo, text, stitchCount]) => ({ rowNo, text, stitchCount }));

export const BASE_PATTERNS = [
  {
    _id: "pat_sasa_01",
    skuCode: "TZ-SASA-01",
    version: 1,
    status: "approved",
    parts: [
      {
        partName: "主体",
        steps: mkPatternSteps([
          [1, "奶白 环起 6X", 6],
          [2, "6V（共 12 针）", 12],
          [3, "隔一加一（X, V）×6（共 18 针）", 18],
          [4, "不加不减 18X，塞棉收口留长线", 18],
        ]),
      },
      {
        partName: "腮红与挂绳",
        steps: mkPatternSteps([[1, "樱花粉 锁针 18CH 做顶部挂绳", 18], [2, "缝合双耳并绣出眼睛", 4]]),
      },
    ],
  },
  {
    _id: "pat_papa_01",
    skuCode: "TZ-PAPA-01",
    version: 1,
    status: "approved",
    parts: [{ partName: "主体", steps: mkPatternSteps([[1, "樱花粉 环起 6X", 6], [2, "6V（共 12 针）", 12]]) }],
  },
];

export const BASE_STYLES = [
  {
    _id: "TZ-SASA-01", name: "天真宝宝·sasa 挂件", standardMin: 90, patternId: "pat_sasa_01",
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }, { yarnCode: "YARN-PINK-02", netWeightG: 10 }],
    materialCostFen: 269, yarnPoolAccrualFen: 400, craftFeeFen: 2800,
  },
  {
    _id: "TZ-PAPA-01", name: "天真宝宝·papa 桌面摆件", standardMin: 110, patternId: "pat_papa_01",
    yarnBom: [{ yarnCode: "YARN-PINK-02", netWeightG: 25 }],
    materialCostFen: 231, yarnPoolAccrualFen: 350, craftFeeFen: 3200,
  },
];

export const BASE_PRODUCTS = [
  ["prod_sasa_ready", "TZ-SASA-01", "ready_stock", "天真宝宝·sasa（48小时内发出）", "sasa", 5800, 1],
  ["prod_sasa_mto", "TZ-SASA-01", "made_to_order", "天真宝宝·sasa（手艺人现钩）", "sasa", 5800, 2],
  ["prod_papa_mto", "TZ-PAPA-01", "made_to_order", "天真宝宝·papa（手艺人现钩）", "papa", 6800, 3],
  ["prod_papa_ready", "TZ-PAPA-01", "ready_stock", "天真宝宝·papa（48小时内发出）", "papa", 6800, 4],
];

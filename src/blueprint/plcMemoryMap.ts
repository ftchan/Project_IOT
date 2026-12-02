export type PlcMemoryArea = "I" | "Q" | "M" | "V";
export type RobotIoArea = "DI" | "DO";
export type MemoryArea = PlcMemoryArea | RobotIoArea;

export interface PlcMemoryEntry {
  address: string;
  area: PlcMemoryArea;
  name: string;
  group: string;
  note?: string;
  linkedRobot?: string;
}

export interface RobotIoEntry {
  address: string;
  area: RobotIoArea;
  name: string;
  group: string;
  note?: string;
  linkedPlc?: string;
}

export const PLC_BIT_PATTERN = /^[IQMV]\d{1,5}\.[0-7]$/;
export const ROBOT_IO_PATTERN = /^D[IO]\d{1,3}_\d{1,2}$/;

export function isRobotIoAddress(address: string): boolean {
  return ROBOT_IO_PATTERN.test(address);
}

/** 西门子 S7-200 SMART PLC 存储区与物理 I/O 点表（I / Q / M / V） */
export const PLC_MEMORY_MAP: readonly PlcMemoryEntry[] = [
  // PLC 输入 (I 区)
  { address: "I0.0", area: "I", name: "急停", group: "系统控制" },
  { address: "I0.1", area: "I", name: "手动/自动", group: "系统控制" },
  { address: "I0.2", area: "I", name: "启动", group: "系统控制" },
  { address: "I0.3", area: "I", name: "停止", group: "系统控制" },
  { address: "I0.4", area: "I", name: "模式确认", group: "系统控制" },
  { address: "I0.5", area: "I", name: "Axis_1传感器 (Z轴LMT+)", group: "龙门滑台" },
  { address: "I0.6", area: "I", name: "Axis_1 LMT- (Z轴负限位)", group: "龙门滑台" },
  { address: "I0.7", area: "I", name: "Axis_1 RPS (Z轴回零点)", group: "龙门滑台" },
  { address: "I1.0", area: "I", name: "Axis_0传感器 (Y轴LMT+)", group: "龙门滑台" },
  { address: "I1.1", area: "I", name: "Axis_0 LMT- (Y轴负限位)", group: "龙门滑台" },
  { address: "I1.2", area: "I", name: "Axis_0 RPS (Y轴回零点)", group: "龙门滑台" },
  { address: "I1.3", area: "I", name: "机器人夹爪1检测_收", group: "ABB 交互" },
  { address: "I1.4", area: "I", name: "机器人夹爪1检测_放", group: "ABB 交互" },
  { address: "I1.5", area: "I", name: "胶筒夹爪检测_收", group: "点胶工位" },
  { address: "I1.6", area: "I", name: "胶筒夹爪检测_放", group: "点胶工位" },
  { address: "I1.7", area: "I", name: "YZ平台物料到达检测", group: "UV 传送带", note: "UV 传送带末端黄色红外传感器" },
  { address: "I2.0", area: "I", name: "YZ平台夹爪检测_收", group: "龙门滑台" },
  { address: "I2.1", area: "I", name: "YZ平台夹爪检测_放", group: "龙门滑台" },
  { address: "I2.2", area: "I", name: "输送带1物料检测", group: "普通传送带", note: "普通传送带黄色红外传感器" },
  { address: "I3.0", area: "I", name: "PLC←机器人_DO10_0", group: "ABB 交互", linkedRobot: "DO10_0" },
  { address: "I3.1", area: "I", name: "PLC←机器人_DO10_1", group: "ABB 交互", linkedRobot: "DO10_1" },
  { address: "I3.2", area: "I", name: "PLC←机器人_DO10_2", group: "ABB 交互", linkedRobot: "DO10_2" },
  { address: "I3.3", area: "I", name: "do_auto_on (自动模式反馈)", group: "ABB 交互", linkedRobot: "DO10_10" },
  { address: "I3.4", area: "I", name: "do_motor_on (电机上电反馈)", group: "ABB 交互", linkedRobot: "DO10_11" },
  { address: "I3.5", area: "I", name: "do_motor_off (电机下电反馈)", group: "ABB 交互", linkedRobot: "DO10_12" },
  { address: "I3.6", area: "I", name: "UV区物料放置完成", group: "UV 传送带", linkedRobot: "DO10_5", note: "来自机器人 DO10_5 do_material_placed" },
  { address: "I3.7", area: "I", name: "预留输入 I3.7", group: "预留" },
  { address: "I4.0", area: "I", name: "预留输入 I4.0", group: "预留" },
  { address: "I4.1", area: "I", name: "预留输入 I4.1", group: "预留" },
  { address: "I4.2", area: "I", name: "预留输入 I4.2", group: "预留" },
  { address: "I4.3", area: "I", name: "预留输入 I4.3", group: "预留" },
  { address: "I4.4", area: "I", name: "预留输入 I4.4", group: "预留" },
  { address: "I4.5", area: "I", name: "预留输入 I4.5", group: "预留" },
  { address: "I4.6", area: "I", name: "预留输入 I4.6", group: "预留" },
  { address: "I4.7", area: "I", name: "预留输入 I4.7", group: "预留" },

  // PLC 输出 (Q 区)
  { address: "Q0.0", area: "Q", name: "Axis_0_PUL", group: "龙门滑台", note: "龙门水平轴步进脉冲" },
  { address: "Q0.1", area: "Q", name: "Axis_1_PUL", group: "龙门滑台", note: "龙门垂直轴步进脉冲" },
  { address: "Q0.2", area: "Q", name: "Axis_0_DIR", group: "龙门滑台", note: "龙门水平轴方向" },
  { address: "Q0.7", area: "Q", name: "Axis_1_DIR", group: "龙门滑台", note: "龙门垂直轴方向" },
  { address: "Q1.0", area: "Q", name: "警示灯_红灯", group: "指示灯" },
  { address: "Q1.1", area: "Q", name: "警示灯_黄灯", group: "指示灯" },
  { address: "Q1.2", area: "Q", name: "警示灯_绿灯", group: "指示灯" },
  { address: "Q1.3", area: "Q", name: "蜂鸣器", group: "指示灯" },
  { address: "Q1.5", area: "Q", name: "视觉检测照明", group: "视觉检测", note: "质检相机暖黄补光" },
  { address: "Q1.6", area: "Q", name: "胶筒固定夹爪", group: "点胶工位" },
  { address: "Q1.7", area: "Q", name: "YZ平台夹爪", group: "龙门滑台", note: "龙门夹爪开合" },
  { address: "Q2.0", area: "Q", name: "di_Vision_comp (视觉检测完成)", group: "视觉检测", linkedRobot: "DI10_14", note: "通知机器人视觉检测完成" },
  { address: "Q2.1", area: "Q", name: "di_Vision_ok (视觉检测OK)", group: "视觉检测", linkedRobot: "DI10_15", note: "通知机器人视觉结果 OK" },
  { address: "Q2.4", area: "Q", name: "启动停止指示灯", group: "指示灯" },
  { address: "Q2.5", area: "Q", name: "自动运行指示灯", group: "指示灯" },
  { address: "Q2.6", area: "Q", name: "手动运行指示灯", group: "指示灯" },
  { address: "Q8.0", area: "Q", name: "di_pp_to_main (程序指针到Main)", group: "ABB 交互", linkedRobot: "DI10_8" },
  { address: "Q8.1", area: "Q", name: "di_motor_on (电机上电)", group: "ABB 交互", linkedRobot: "DI10_9" },
  { address: "Q8.2", area: "Q", name: "di_start (机器人启动)", group: "ABB 交互", linkedRobot: "DI10_10" },
  { address: "Q8.3", area: "Q", name: "di_stop (机器人停止)", group: "ABB 交互", linkedRobot: "DI10_11" },
  { address: "Q8.4", area: "Q", name: "UV光源电源控制", group: "UV 传送带", note: "UV 固化灯点亮" },
  { address: "Q8.5", area: "Q", name: "步进驱动器电源控制", group: "龙门滑台" },
  { address: "Q8.6", area: "Q", name: "产品输送带1电源控制", group: "普通传送带", note: "普通传送带运转" },
  { address: "Q8.7", area: "Q", name: "产品输送带2电源控制", group: "UV 传送带", note: "UV 传送带运转" },
  { address: "Q12.0", area: "Q", name: "gi_shuru (组输入0)", group: "ABB 交互", linkedRobot: "DI10_0", note: "EM_DR08 → DSQC652 组输入位 0" },
  { address: "Q12.1", area: "Q", name: "EM_DR08 组输入1", group: "ABB 交互", linkedRobot: "DI10_1", note: "EM_DR08 → DSQC652 组输入位 1" },
  { address: "Q12.2", area: "Q", name: "EM_DR08 组输入2", group: "ABB 交互", linkedRobot: "DI10_2", note: "EM_DR08 → DSQC652 组输入位 2" },
  { address: "Q12.3", area: "Q", name: "EM_DR08 组输入3", group: "ABB 交互", linkedRobot: "DI10_3", note: "EM_DR08 → DSQC652 组输入位 3" },
  { address: "Q12.4", area: "Q", name: "di_gripper_collect (夹爪闭合)", group: "ABB 交互", linkedRobot: "DI10_4" },
  { address: "Q12.5", area: "Q", name: "di_gripper_put (夹爪释放)", group: "ABB 交互", linkedRobot: "DI10_5" },
  { address: "Q12.6", area: "Q", name: "di_material_in (物料到位)", group: "ABB 交互", linkedRobot: "DI10_6" },
  { address: "Q12.7", area: "Q", name: "di_motor_off (电机下电)", group: "ABB 交互", linkedRobot: "DI10_7" },

  // M 标志位与状态字节
  { address: "M0.0", area: "M", name: "设备手动模式标志", group: "设备状态" },
  { address: "M0.1", area: "M", name: "设备自动模式标志", group: "设备状态" },
  { address: "M0.2", area: "M", name: "设备运行中标志", group: "设备状态" },
  { address: "M0.3", area: "M", name: "设备停止状态指示灯-红灯", group: "设备状态" },
  { address: "M0.4", area: "M", name: "设备手动状态指示灯-黄灯闪烁", group: "设备状态" },
  { address: "M0.5", area: "M", name: "设备自动状态指示灯-黄灯常亮", group: "设备状态" },
  { address: "M0.6", area: "M", name: "设备运行状态指示灯-绿灯常亮", group: "设备状态" },
  { address: "MB1", area: "M", name: "设备运行状态字节", group: "设备状态" },
  { address: "M2.0", area: "M", name: "YZ平台夹爪控制手动", group: "手动控制" },
  { address: "M2.1", area: "M", name: "UV光源电源控制手动", group: "手动控制" },
  { address: "M2.2", area: "M", name: "产品输送带1电源控制手动", group: "手动控制" },
  { address: "M2.3", area: "M", name: "产品输送带2电源控制手动", group: "手动控制" },
  { address: "M2.4", area: "M", name: "胶筒夹爪控制手动", group: "手动控制" },
  { address: "M2.5", area: "M", name: "视觉检测光源控制手动", group: "手动控制" },
  { address: "M3.0", area: "M", name: "机械臂外部启动_pp_to_main", group: "ABB 交互" },
  { address: "M3.1", area: "M", name: "机械臂外部启动_motor_on", group: "ABB 交互" },
  { address: "M3.2", area: "M", name: "机械臂外部启动_start", group: "ABB 交互" },
  { address: "M3.3", area: "M", name: "机械臂外部启动_stop", group: "ABB 交互" },
  { address: "M3.4", area: "M", name: "机械臂外部启动_motor_off", group: "ABB 交互" },
  { address: "M4.0", area: "M", name: "YZ平台夹爪打开到位", group: "到位检测" },
  { address: "M4.1", area: "M", name: "YZ平台夹爪闭合到位", group: "到位检测" },
  { address: "M4.2", area: "M", name: "机器人夹爪打开到位", group: "到位检测" },
  { address: "M4.3", area: "M", name: "机器人夹爪闭合到位", group: "到位检测" },
  { address: "M4.4", area: "M", name: "YZ平台物料到达", group: "到位检测" },
  { address: "M4.5", area: "M", name: "胶筒夹爪打开到位", group: "到位检测" },
  { address: "M4.6", area: "M", name: "胶筒夹爪闭合到位", group: "到位检测" },
  { address: "M4.7", area: "M", name: "输送带1物料到达", group: "到位检测" },
  { address: "MB5", area: "M", name: "机器人组输出 DO10_0-2", group: "ABB 交互" },
  { address: "M6.0", area: "M", name: "机器人自动模式运行中", group: "ABB 交互" },
  { address: "M6.1", area: "M", name: "机器人电机已开启", group: "ABB 交互" },
  { address: "M6.2", area: "M", name: "机器人电机已关闭", group: "ABB 交互" },
  { address: "M6.3", area: "M", name: "机器人程序指针到Main", group: "ABB 交互" },
  { address: "M6.4", area: "M", name: "机器人电机上电", group: "ABB 交互" },
  { address: "M6.5", area: "M", name: "机器人启动运行", group: "ABB 交互" },
  { address: "M6.6", area: "M", name: "机器人运行停止", group: "ABB 交互" },
  { address: "M6.7", area: "M", name: "机器人电机下电", group: "ABB 交互" },
  { address: "MB7", area: "M", name: "机器人组输出状态字节", group: "ABB 交互" },
  { address: "M8.0", area: "M", name: "Axis_Y_LMT_P_Sens", group: "龙门滑台" },
  { address: "M8.1", area: "M", name: "Axis_Y_LMT_N_Sens", group: "龙门滑台" },
  { address: "M8.2", area: "M", name: "Axis_Y_RPS_Sens", group: "龙门滑台" },
  { address: "M8.3", area: "M", name: "Axis_Z_LMT_P_Sens", group: "龙门滑台" },
  { address: "M8.4", area: "M", name: "Axis_Z_LMT_N_Sens", group: "龙门滑台" },
  { address: "M8.5", area: "M", name: "Axis_Z_RPS_Sens", group: "龙门滑台" },
  { address: "MB9", area: "M", name: "机器人组输入 DI10_0-3", group: "ABB 交互" },
  { address: "M10.0", area: "M", name: "视觉检测完成", group: "视觉检测" },
  { address: "M10.1", area: "M", name: "视觉检测结果OK", group: "视觉检测" },
  { address: "M10.2", area: "M", name: "轴停止运行", group: "龙门滑台" },
  { address: "M10.3", area: "M", name: "YZ平台夹爪控制自动", group: "龙门滑台" },
  { address: "M10.4", area: "M", name: "视觉检测完成上位机状态标志", group: "视觉检测", note: "来自上位机" },
  { address: "M10.5", area: "M", name: "视觉检测结果OK上位机状态标志", group: "视觉检测", note: "来自上位机" },
  { address: "M10.6", area: "M", name: "视觉检测结果NG上位机状态标志", group: "视觉检测", note: "来自上位机" },
  { address: "M10.7", area: "M", name: "视觉检测光源控制自动", group: "视觉检测", note: "发送给上位机" },
  { address: "M11.0", area: "M", name: "输送带1自动运行控制1-输送带运行", group: "普通传送带" },
  { address: "M11.1", area: "M", name: "输送带1自动运行控制1-UV区物料放置完成", group: "UV 传送带" },
  { address: "M12.0", area: "M", name: "输送带2自动运行控制1-UV灯光源", group: "UV 传送带" },
  { address: "M12.1", area: "M", name: "输送带2自动运行控制2-输送带启动", group: "UV 传送带" },
  { address: "M12.2", area: "M", name: "输送带2自动运行控制3-入库指令", group: "龙门滑台" },
  { address: "M13.0", area: "M", name: "抓取动作步1", group: "自动流程" },
  { address: "M13.1", area: "M", name: "抓取动作步2", group: "自动流程" },
  { address: "M13.2", area: "M", name: "抓取动作步3", group: "自动流程" },
  { address: "M13.3", area: "M", name: "抓取动作步4", group: "自动流程" },
  { address: "M13.4", area: "M", name: "抓取动作步5", group: "自动流程" },
  { address: "M13.5", area: "M", name: "抓取动作步6", group: "自动流程" },
  { address: "M13.6", area: "M", name: "抓取动作步7", group: "自动流程" },
  { address: "M13.7", area: "M", name: "抓取动作步8", group: "自动流程" },
  { address: "M14.0", area: "M", name: "视觉检测动作1", group: "视觉检测" },
  { address: "M14.1", area: "M", name: "视觉检测动作2", group: "视觉检测" },
  { address: "M14.2", area: "M", name: "视觉检测动作3", group: "视觉检测" },
  { address: "M14.3", area: "M", name: "视觉检测动作4", group: "视觉检测" },
  { address: "M14.4", area: "M", name: "视觉检测动作5", group: "视觉检测" },
  { address: "M14.5", area: "M", name: "视觉检测动作6", group: "视觉检测" },
  { address: "M14.6", area: "M", name: "视觉检测动作7", group: "视觉检测" },
  { address: "M14.7", area: "M", name: "视觉检测动作8", group: "视觉检测" },
  { address: "M20.0", area: "M", name: "上位机控制位", group: "上位机" },

  // V 存储区：通信配置与步进运动控制
  { address: "VB0-VB49", area: "V", name: "OPC 通信存储区", group: "通信存储区" },
  { address: "VB100-VB544", area: "V", name: "MODBUS_TCP_SERVER 存储区", group: "通信存储区" },

  // Axis 初始操作 (VB600)
  { address: "V600.0", area: "V", name: "轴使能", group: "步进轴" },
  { address: "V600.1", area: "V", name: "轴手动", group: "步进轴" },
  { address: "V600.2", area: "V", name: "Y轴手动方向控制", group: "步进轴" },
  { address: "V600.3", area: "V", name: "Z轴手动方向控制", group: "步进轴" },
  { address: "V600.4", area: "V", name: "轴回零", group: "步进轴" },
  { address: "VD602", area: "V", name: "Y轴手动速度", group: "步进轴" },
  { address: "VD606", area: "V", name: "Z轴手动速度", group: "步进轴" },
  { address: "V610.0", area: "V", name: "步进驱动器电源控制", group: "步进轴" },

  // Axis_0 (Y轴) 操作 (VB700)
  { address: "V700.0", area: "V", name: "Y轴手动运行", group: "步进轴" },
  { address: "V700.1", area: "V", name: "Y轴手动正向点动", group: "步进轴" },
  { address: "V700.2", area: "V", name: "Y轴手动反向点动", group: "步进轴" },
  { address: "V700.3", area: "V", name: "Y轴动作完成", group: "步进轴" },
  { address: "VB701", area: "V", name: "Y轴错误代码", group: "步进轴" },
  { address: "VD702", area: "V", name: "Y轴当前位置", group: "步进轴" },
  { address: "VD706", area: "V", name: "Y轴当前速度", group: "步进轴" },
  { address: "V710.0", area: "V", name: "Y轴当前运行方向", group: "步进轴" },
  { address: "V710.1", area: "V", name: "Y轴回零完成", group: "步进轴" },

  // Axis_1 (Z轴) 操作 (VB800)
  { address: "V800.0", area: "V", name: "Z轴手动运行", group: "步进轴" },
  { address: "V800.1", area: "V", name: "Z轴手动正向点动", group: "步进轴" },
  { address: "V800.2", area: "V", name: "Z轴手动反向点动", group: "步进轴" },
  { address: "V800.3", area: "V", name: "Z轴动作完成", group: "步进轴" },
  { address: "VB801", area: "V", name: "Z轴错误代码", group: "步进轴" },
  { address: "VD802", area: "V", name: "Z轴当前位置", group: "步进轴" },
  { address: "VD806", area: "V", name: "Z轴当前速度", group: "步进轴" },
  { address: "V810.0", area: "V", name: "Z轴当前运行方向", group: "步进轴" },
  { address: "V810.1", area: "V", name: "Z轴回零完成", group: "步进轴" },

  // 拾取路径 (VB900) 与轴数据块 (VB1000/VB1100)
  { address: "VD900", area: "V", name: "Y轴拾取点位置", group: "拾取路径" },
  { address: "VD904", area: "V", name: "Y轴放置点初始化", group: "拾取路径" },
  { address: "VD908", area: "V", name: "Y轴放置点起始位置", group: "拾取路径" },
  { address: "VD912", area: "V", name: "Y轴放置点位置偏移", group: "拾取路径" },
  { address: "VD916", area: "V", name: "Z轴上升安全位置", group: "拾取路径" },
  { address: "VD920", area: "V", name: "Z轴下降拾取位置", group: "拾取路径" },
  { address: "VD924", area: "V", name: "Z轴下降放置位置", group: "拾取路径" },
  { address: "VB928", area: "V", name: "Y轴偏移位置计数", group: "拾取路径" },
  { address: "VB929", area: "V", name: "轴拾取定位动作状态字节", group: "拾取路径" },
  { address: "VB1000-VB1092", area: "V", name: "Axis_0 轴配置存储区", group: "步进轴" },
  { address: "VB1100-VB1192", area: "V", name: "Axis_1 轴配置存储区", group: "步进轴" },

  // TCP_ROBOT_YZ 通信状态 (V1500)
  { address: "V1500.0", area: "V", name: "TCP_C_Done", group: "通信存储区" },
  { address: "V1500.1", area: "V", name: "TCP_C_Busy", group: "通信存储区" },
  { address: "V1500.2", area: "V", name: "TCP_C_Error", group: "通信存储区" },
  { address: "VB1501", area: "V", name: "TCP_C_Status", group: "通信存储区" },
  { address: "V1502.0", area: "V", name: "TCP_R_Done", group: "通信存储区" },
  { address: "V1502.1", area: "V", name: "TCP_R_Busy", group: "通信存储区" },
  { address: "V1502.2", area: "V", name: "TCP_R_Error", group: "通信存储区" },
  { address: "VB1503", area: "V", name: "TCP_R_Status", group: "通信存储区" },
  { address: "VW1504", area: "V", name: "TCP_R_Length", group: "通信存储区" },
  { address: "V1506.0", area: "V", name: "MBUST_Server_Done", group: "通信存储区" },
  { address: "VB1507", area: "V", name: "MBUST_Server_Error", group: "通信存储区" },

  // Device_ManOP 手动控制与胶筒切换 (V1600-V1601)
  { address: "V1600.0", area: "V", name: "YZ平台夹爪控制手动", group: "手动控制" },
  { address: "V1600.1", area: "V", name: "UV光源电源控制手动", group: "手动控制" },
  { address: "V1600.2", area: "V", name: "产品输送带1电源控制手动", group: "手动控制" },
  { address: "V1600.3", area: "V", name: "产品输送带2电源控制手动", group: "手动控制" },
  { address: "V1600.4", area: "V", name: "胶筒夹爪控制手动", group: "手动控制" },
  { address: "V1600.5", area: "V", name: "视觉检测光源控制手动", group: "手动控制" },
  { address: "V1601.0", area: "V", name: "Man_Bot_EX_PP_To_Main", group: "手动控制" },
  { address: "V1601.1", area: "V", name: "Man_Bot_EX_Motor_On", group: "手动控制" },
  { address: "V1601.2", area: "V", name: "Man_Bot_EX_Start", group: "手动控制" },
  { address: "V1601.3", area: "V", name: "Man_Bot_EX_Stop", group: "手动控制" },
  { address: "V1601.4", area: "V", name: "Man_Bot_EX_Motor_Off", group: "手动控制" },
  { address: "V1601.5", area: "V", name: "Glue_Tube_Change (更换胶筒)", group: "点胶工位" },
  { address: "V1601.6", area: "V", name: "Glue_Tube_Change_Over (换胶完成)", group: "点胶工位" },
  { address: "V1601.7", area: "V", name: "Auto_Glue_Tube_Gripper (自动胶筒夹爪)", group: "点胶工位" },

  // 机器人数据处理与接收缓冲区 (VB2000 / VB3300)
  { address: "VD2000", area: "V", name: "机器人接收原始数据间接寻址高字指针", group: "通信存储区" },
  { address: "VD2004", area: "V", name: "机器人接收原始数据间接寻址低字指针", group: "通信存储区" },
  { address: "VD2008", area: "V", name: "高低字转换间接寻址高字指针", group: "通信存储区" },
  { address: "VD2012", area: "V", name: "高低字转换间接寻址低字指针", group: "通信存储区" },
  { address: "VD2016", area: "V", name: "机器人接收数据显示", group: "通信存储区" },
  { address: "VW2020", area: "V", name: "FOR循环索引", group: "通信存储区" },
  { address: "VB3300-VB3399", area: "V", name: "PLC接收原始数据存储 (100B)", group: "通信存储区" },
  { address: "VB3400-VB3499", area: "V", name: "高低字和字节转换数据存储 (100B)", group: "通信存储区" },
  { address: "VB3500-VB3599", area: "V", name: "最终接收数据存储 (100B)", group: "通信存储区" },

  // Y轴 / Z轴定位测试 (V4000 / V4100)
  { address: "VD4000", area: "V", name: "Y轴定位测试点", group: "定位测试" },
  { address: "VD4004", area: "V", name: "Y轴定位测试速度", group: "定位测试" },
  { address: "V4008.0", area: "V", name: "Y轴定位测试停止", group: "定位测试" },
  { address: "V4008.1", area: "V", name: "Y轴定位测试启动", group: "定位测试" },
  { address: "V4009.0", area: "V", name: "Y轴定位测试动作完成", group: "定位测试" },
  { address: "VB4010", area: "V", name: "Y轴定位测试错误代码", group: "定位测试" },
  { address: "VD4012", area: "V", name: "Y轴定位测试当前位置", group: "定位测试" },
  { address: "VD4016", area: "V", name: "Y轴定位测试当前速度", group: "定位测试" },
  { address: "VD4100", area: "V", name: "Z轴定位测试点", group: "定位测试" },
  { address: "VD4104", area: "V", name: "Z轴定位测试速度", group: "定位测试" },
  { address: "V4108.0", area: "V", name: "Z轴定位测试停止", group: "定位测试" },
  { address: "V4108.1", area: "V", name: "Z轴定位测试启动", group: "定位测试" },
  { address: "V4109.0", area: "V", name: "Z轴定位测试动作完成", group: "定位测试" },
  { address: "VB4110", area: "V", name: "Z轴定位测试错误代码", group: "定位测试" },
  { address: "VD4112", area: "V", name: "Z轴定位测试当前位置", group: "定位测试" },
  { address: "VD4116", area: "V", name: "Z轴定位测试当前速度", group: "定位测试" },

  // Y轴 / Z轴定位指令数据 (V4200 / V4300)
  { address: "VB4200", area: "V", name: "Y轴定位错误代码", group: "定位指令" },
  { address: "VD4202", area: "V", name: "Y轴定位当前位置1", group: "定位指令" },
  { address: "VD4206", area: "V", name: "Y轴定位当前速度", group: "定位指令" },
  { address: "VD4210", area: "V", name: "Y轴定位运行速度", group: "定位指令" },
  { address: "V4214.0", area: "V", name: "Y轴定位动作完成1", group: "定位指令" },
  { address: "V4214.1", area: "V", name: "Y轴定位动作完成2", group: "定位指令" },
  { address: "V4214.2", area: "V", name: "Y轴定位动作完成3", group: "定位指令" },
  { address: "V4214.3", area: "V", name: "Y轴定位动作完成4", group: "定位指令" },
  { address: "V4214.4", area: "V", name: "Y轴定位动作完成5", group: "定位指令" },
  { address: "V4214.5", area: "V", name: "Y轴定位动作完成6", group: "定位指令" },
  { address: "V4214.6", area: "V", name: "Y轴定位动作完成7", group: "定位指令" },
  { address: "V4214.7", area: "V", name: "Y轴定位动作完成8", group: "定位指令" },
  { address: "VD4216", area: "V", name: "Y轴定位当前位置2", group: "定位指令" },
  { address: "VD4220", area: "V", name: "Y轴定位当前位置3", group: "定位指令" },
  { address: "VD4224", area: "V", name: "Y轴定位当前位置4", group: "定位指令" },
  { address: "VD4228", area: "V", name: "Y轴定位当前位置5", group: "定位指令" },
  { address: "VB4300", area: "V", name: "Z轴定位错误代码", group: "定位指令" },
  { address: "VD4302", area: "V", name: "Z轴定位当前位置1", group: "定位指令" },
  { address: "VD4306", area: "V", name: "Z轴定位当前速度", group: "定位指令" },
  { address: "VD4310", area: "V", name: "Z轴定位运行速度", group: "定位指令" },
  { address: "V4314.0", area: "V", name: "Z轴定位动作完成1", group: "定位指令" },
  { address: "V4314.1", area: "V", name: "Z轴定位动作完成2", group: "定位指令" },
  { address: "V4314.2", area: "V", name: "Z轴定位动作完成3", group: "定位指令" },
  { address: "V4314.3", area: "V", name: "Z轴定位动作完成4", group: "定位指令" },
  { address: "V4314.4", area: "V", name: "Z轴定位动作完成5", group: "定位指令" },
  { address: "V4314.5", area: "V", name: "Z轴定位动作完成6", group: "定位指令" },
  { address: "V4314.6", area: "V", name: "Z轴定位动作完成7", group: "定位指令" },
  { address: "V4314.7", area: "V", name: "Z轴定位动作完成8", group: "定位指令" },
  { address: "VD4316", area: "V", name: "Z轴定位当前位置2", group: "定位指令" },
  { address: "VD4320", area: "V", name: "Z轴定位当前位置3", group: "定位指令" },
  { address: "VD4324", area: "V", name: "Z轴定位当前位置4", group: "定位指令" },
  { address: "VD4328", area: "V", name: "Z轴定位当前位置5", group: "定位指令" },
];

/** ABB IRB120 DSQC652 机器人数字量输入 / 输出点表（DI / DO） */
export const ROBOT_IO_MAP: readonly RobotIoEntry[] = [
  // 机器人输入 (DI10_0 .. DI10_15，PLC 输出 → 机器人 DSQC652_X12)
  { address: "DI10_0", area: "DI", name: "gi_shuru (组输入0)", group: "PLC 交互", linkedPlc: "Q12.0", note: "来自 EM_DR08 Q12.0" },
  { address: "DI10_1", area: "DI", name: "组输入1", group: "PLC 交互", linkedPlc: "Q12.1", note: "来自 EM_DR08 Q12.1" },
  { address: "DI10_2", area: "DI", name: "组输入2", group: "PLC 交互", linkedPlc: "Q12.2", note: "来自 EM_DR08 Q12.2" },
  { address: "DI10_3", area: "DI", name: "组输入3", group: "PLC 交互", linkedPlc: "Q12.3", note: "来自 EM_DR08 Q12.3" },
  { address: "DI10_4", area: "DI", name: "di_gripper_collect", group: "末端执行", linkedPlc: "Q12.4", note: "夹爪闭合指令" },
  { address: "DI10_5", area: "DI", name: "di_gripper_put", group: "末端执行", linkedPlc: "Q12.5", note: "夹爪释放指令" },
  { address: "DI10_6", area: "DI", name: "di_material_in", group: "工艺触发", linkedPlc: "Q12.6", note: "进料物料到位通知" },
  { address: "DI10_7", area: "DI", name: "di_motor_off", group: "系统控制", linkedPlc: "Q12.7", note: "机器人电机下电" },
  { address: "DI10_8", area: "DI", name: "di_pp_to_main", group: "系统控制", linkedPlc: "Q8.0", note: "程序指针复位到 Main" },
  { address: "DI10_9", area: "DI", name: "di_motor_on", group: "系统控制", linkedPlc: "Q8.1", note: "机器人电机上电" },
  { address: "DI10_10", area: "DI", name: "di_start", group: "系统控制", linkedPlc: "Q8.2", note: "机器人启动运行" },
  { address: "DI10_11", area: "DI", name: "di_stop", group: "系统控制", linkedPlc: "Q8.3", note: "机器人停止运行" },
  { address: "DI10_12", area: "DI", name: "预留输入 DI10_12", group: "预留" },
  { address: "DI10_13", area: "DI", name: "预留输入 DI10_13", group: "预留" },
  { address: "DI10_14", area: "DI", name: "di_Vision_comp", group: "视觉检测", linkedPlc: "Q2.0", note: "视觉检测完成" },
  { address: "DI10_15", area: "DI", name: "di_Vision_ok", group: "视觉检测", linkedPlc: "Q2.1", note: "视觉检测结果 OK" },

  // 机器人输出 (DO10_0 .. DO10_15，机器人 DSQC652 → PLC / 末端执行器)
  { address: "DO10_0", area: "DO", name: "机器人至PLC信号0", group: "PLC 交互", linkedPlc: "I3.0", note: "输出至 PLC I3.0" },
  { address: "DO10_1", area: "DO", name: "机器人至PLC信号1", group: "PLC 交互", linkedPlc: "I3.1", note: "输出至 PLC I3.1" },
  { address: "DO10_2", area: "DO", name: "机器人至PLC信号2", group: "PLC 交互", linkedPlc: "I3.2", note: "输出至 PLC I3.2" },
  { address: "DO10_3", area: "DO", name: "do_penjiao (喷胶)", group: "点胶执行", note: "控制 UV 胶筒点胶针伸出喷胶" },
  { address: "DO10_4", area: "DO", name: "do_jiazhua (夹爪)", group: "末端执行", note: "直接驱动 ABB 夹爪闭合/打开" },
  { address: "DO10_5", area: "DO", name: "do_material_placed", group: "工艺反馈", linkedPlc: "I3.6", note: "UV 区放料完成 → PLC I3.6" },
  { address: "DO10_6", area: "DO", name: "预留输出 DO10_6", group: "预留" },
  { address: "DO10_7", area: "DO", name: "do_kuaihuan (快换)", group: "末端执行", note: "快换盘锁紧/解锁" },
  { address: "DO10_8", area: "DO", name: "do_zhenkong_shuang", group: "末端执行", note: "双真空吸盘电磁阀" },
  { address: "DO10_9", area: "DO", name: "do_vacuum_dan", group: "末端执行", note: "单真空吸盘电磁阀" },
  { address: "DO10_10", area: "DO", name: "do_auto_on", group: "系统状态", linkedPlc: "I3.3", note: "自动模式反馈 → PLC I3.3" },
  { address: "DO10_11", area: "DO", name: "do_motor_on", group: "系统状态", linkedPlc: "I3.4", note: "电机上电反馈 → PLC I3.4" },
  { address: "DO10_12", area: "DO", name: "do_motor_off", group: "系统状态", linkedPlc: "I3.5", note: "电机下电反馈 → PLC I3.5" },
  { address: "DO10_13", area: "DO", name: "预留输出 DO10_13", group: "预留" },
  { address: "DO10_14", area: "DO", name: "预留输出 DO10_14", group: "预留" },
  { address: "DO10_15", area: "DO", name: "预留输出 DO10_15", group: "预留" },
];

/** 通信架构页 ABB IRB120 卡片上实时展示的关键机器人输入/输出对 */
export const KEY_ROBOT_IO_ROWS: readonly { label: string; di: string; do: string }[] = [
  { label: "启停/自动", di: "DI10_10", do: "DO10_10" },
  { label: "电机上电", di: "DI10_9", do: "DO10_11" },
  { label: "进料/喷胶", di: "DI10_6", do: "DO10_3" },
  { label: "夹爪控制", di: "DI10_4", do: "DO10_4" },
  { label: "视觉/放料", di: "DI10_14", do: "DO10_5" },
];

function shortLabel(entry: { address: string; name: string }) {
  const shortName = entry.name.replace(/\s*\(.*?\)\s*/g, "").slice(0, 10);
  return `${entry.address} ${shortName}`;
}

export const PLC_INPUT_OPTIONS: [string, string][] = PLC_MEMORY_MAP
  .filter(entry => (entry.area === "I" || entry.area === "M" || entry.area === "V") && PLC_BIT_PATTERN.test(entry.address))
  .map(entry => [shortLabel(entry), entry.address]);

export const PLC_OUTPUT_OPTIONS: [string, string][] = PLC_MEMORY_MAP
  .filter(entry => (entry.area === "Q" || entry.area === "M" || entry.area === "V") && PLC_BIT_PATTERN.test(entry.address))
  .map(entry => [shortLabel(entry), entry.address]);

export const PLC_I_ONLY_OPTIONS: [string, string][] = PLC_MEMORY_MAP
  .filter(entry => entry.area === "I" && PLC_BIT_PATTERN.test(entry.address))
  .map(entry => [shortLabel(entry), entry.address]);

export const PLC_Q_ONLY_OPTIONS: [string, string][] = PLC_MEMORY_MAP
  .filter(entry => entry.area === "Q" && PLC_BIT_PATTERN.test(entry.address))
  .map(entry => [shortLabel(entry), entry.address]);

export const ROBOT_DI_OPTIONS: [string, string][] = ROBOT_IO_MAP
  .filter(entry => entry.area === "DI")
  .map(entry => [shortLabel(entry), entry.address]);

export const ROBOT_DO_OPTIONS: [string, string][] = ROBOT_IO_MAP
  .filter(entry => entry.area === "DO")
  .map(entry => [shortLabel(entry), entry.address]);

export const REAL_WORK_PLAN = [
  { stage: "infeed", input: "I2.2", output: "Q8.6" },
  { stage: "dispense", input: "I1.3", output: "Q1.6" },
  { stage: "inspect", input: "I1.4", output: "Q1.5" },
  { stage: "cure", input: "I3.6", output: "Q8.4" },
  { stage: "gantry", input: "I1.7", output: "Q1.7" },
] as const;

export const REAL_IO_POINT_PRESETS: readonly { address: string; action: string; label: string }[] = [
  { address: "Q8.6", action: "infeed-belt", label: "产品输送带1电源控制" },
  { address: "I2.2", action: "infeed-sensor", label: "输送带1物料检测" },
  { address: "Q12.4", action: "robot-gripper", label: "di_gripper_collect (→DI10_4)" },
  { address: "Q1.6", action: "dispense-needle", label: "胶筒固定夹爪/点胶" },
  { address: "Q1.5", action: "camera-light", label: "视觉检测照明" },
  { address: "Q8.7", action: "uv-belt", label: "产品输送带2电源控制" },
  { address: "Q8.4", action: "uv-lamp", label: "UV光源电源控制" },
  { address: "I1.7", action: "uv-sensor", label: "YZ平台物料到达检测" },
  { address: "Q0.0", action: "gantry-x", label: "Axis_0_PUL (水平轴)" },
  { address: "Q0.1", action: "gantry-y", label: "Axis_1_PUL (垂直轴)" },
  { address: "Q1.7", action: "gantry-gripper", label: "YZ平台夹爪" },
];

export function describePlcAddress(address: string): string {
  const entry = PLC_MEMORY_MAP.find(item => item.address === address);
  return entry ? `${entry.address} ${entry.name}` : address;
}

export function describeRobotIoAddress(address: string): string {
  const entry = ROBOT_IO_MAP.find(item => item.address === address);
  return entry ? `${entry.address} ${entry.name}` : address;
}

export function describeSignalAddress(address: string): string {
  return isRobotIoAddress(address) ? describeRobotIoAddress(address) : describePlcAddress(address);
}

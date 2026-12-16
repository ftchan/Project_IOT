# 产线助手 RAPID 源码评审示例

本次仅将虚构的计时统计模块作为文本发给产线助手。没有调用现场作业记录，没有上传控制器，也没有编译或执行 RAPID。

## 实际提问

请帮我举例做一次 ABB RAPID 源码静态评审。以下完整模块及数据均为虚构示例，每个数代表一次用时（秒），只有正数有效。请只依据源码，给出示例的有效数量、总和及均值，指出具体逻辑风险和优化空间，说明如何验证。无需运行。

```rapid
MODULE CycleStatsDemo
    CONST num samples{6} := [142,0,146,-1,144,148];
    PROC main()
        VAR num total := 0;
        VAR num validCount := 0;
        VAR num meanValue;
        FOR i FROM 1 TO 6 DO
            IF samples{i} > 0 THEN
                total := total + samples{i};
            ENDIF
        ENDFOR
        FOR j FROM 1 TO 6 DO
            IF samples{j} > 0 THEN
                validCount := validCount + 1;
            ENDIF
        ENDFOR
        meanValue := total / validCount;
        TPWrite NumToStr(meanValue,2);
    ENDPROC
ENDMODULE
```

## 产线助手原始回复

按源码的正数筛选条件静态计算，示例数据有效数量为 4 个，总和 9 分 40 秒，均值 2 分 25 秒。具体风险是 validCount 为 0 时除法会除零，且两个 FOR 循环重复扫描同一数组，数组长度 6 又硬编码在数据和循环中。该写法在本组样本下结果正确，但遇到全为 0 或负数的样本会中断，后续修改数组长度也容易漏改。建议在除法前增加 validCount 大于 0 的保护，验证时用全非正数样本静态走查该分支，并核对循环上限与数组长度一致。

## 数值核对

有效值为 142、146、144、148 秒，共 4 个，合计 580 秒，平均 145 秒。结果与助手的计算一致。

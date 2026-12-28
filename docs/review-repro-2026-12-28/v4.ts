const { normalizeFreeHeadings, cleanFreeReply } = await import("/home/user/Study-Note/web/src/lib/arrange.ts");
const t = { name:"t", sections:[{title:"背景",hint:""},{title:"踩坑",hint:""}] } as any;
console.log(JSON.stringify(normalizeFreeHeadings("## 背景 为什么做\n## **背景**\n## 背景：x\n~~~\n## 背景：code\n~~~\n### 背景：y\n# 背景：z\n## 一、背景",t)));
console.log(JSON.stringify(cleanFreeReply("```markdown\n## 背景\nA\n```\n\n补充一句")));

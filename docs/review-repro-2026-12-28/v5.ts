const { previewMarkdown } = await import("/home/user/Study-Note/web/src/lib/md-import.ts");
const { previewImport, prepareImport } = await import("/home/user/Study-Note/server/import-md.ts");
const samples = {
 obs: "---\ntitle: 我的标题\ntags:\n- go\n- 并发\naliases: [x]\n---\n\n# 正文标题\n内容\n",
 crlfBom: "\uFEFF---\r\ntitle: T2\r\n---\r\nbody\r\n",
 quoted: "---\ntitle: \"a: b\"\n---\nbody\n",
 colonInValue: "---\ntitle: C++ 学习: 指针\n---\nbody\n",
};
for (const [k,v] of Object.entries(samples)) {
  const f = previewMarkdown("2026-01-01-file-name.md", v);
  const s = previewImport("2026-01-01-file-name.md", v);
  console.log(k, "| front:", JSON.stringify(f.title), f.keptKeys, "| server:", JSON.stringify(s.title), "| bodyStartsWith---?", f.body.startsWith("---"), s.body.startsWith("---"));
}
const p = prepareImport({fileName:"x.md",content:samples.obs,group:null,now:"2026-12-28T10:00:00",idTaken:()=>false,newId:()=>"abcd1234"});
console.log(p.text);

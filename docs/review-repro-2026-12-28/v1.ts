import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const R="/home/user/Study-Note/server/";
const { createTools } = await import(R+"agent-tools.ts");
const { openDb } = await import(R+"db.ts");
const { NoteStore } = await import(R+"store.ts");
const { Indexer } = await import(R+"indexer.ts");
const { normalizePlan } = await import(R+"agent-plan.ts");
const { executePlan, undoPlan } = await import(R+"agent-exec.ts");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),"rv-")); const notesRoot=path.join(dataDir,"notes"); fs.mkdirSync(notesRoot);
const store = new NoteStore({ notesRoot, historyDir: path.join(dataDir,".history"), trashDir: path.join(dataDir,".trash") });
const db = openDb(path.join(dataDir,"index.db")); const indexer = new Indexer({db,store});
const a = store.createAt("a.md",{title:"A",body:"hello [[B]]\n"});
store.createAt("b.md",{title:"B",body:"bbb\n", tags:["x"]});
store.createAt("c.md",{title:"C",body:"see [[B]] and [[A]]\n"});
indexer.reindexAll();
const tools = createTools({db,store,notesRoot,readRoots:[notesRoot],dataDir});
console.log("1 read_file a.md =>", (await tools.run("read_file",{path:"a.md"})).content.slice(0,80));
console.log("1 read_dir . =>", (await tools.run("read_dir",{path:"."})).content.slice(0,80));
// 2 rewrite with same body + title change => dropped?
try { const p = normalizePlan({summary:"s",ops:[{kind:"rewrite",path:"b.md",body:"bbb\n",title:"B2"}]},tools.planDeps); console.log("2",JSON.stringify(p.ops)); } catch(e){ console.log("2 err", (e as Error).message); }
// 3 long note truncated read -> rewrite
const long = "x".repeat(45000)+"\nTAIL-SECRET\n";
store.createAt("long.md",{title:"L",body:long}); indexer.reindexAll();
const r = JSON.parse((await tools.run("read_note",{path:"long.md"})).content); console.log("3 read_note has tail?", r.body.includes("TAIL-SECRET"), r.body.length);
// 4 merge into keep, then execute skip create? merge into new; skip the create op
const p4 = normalizePlan({summary:"m",ops:[{kind:"merge",paths:["a.md","b.md"],title:"AB",body:"merged"}]},tools.planDeps);
console.log("4 ops", p4.ops.map(o=>`${o.index}:${o.kind}:${o.path}`).join(" | "));
const res4 = executePlan({store,indexer,dataDir}, p4 as any, {skip:[0]});
console.log("4 exec skip create ->", JSON.stringify(res4.results), "a exists", fs.existsSync(path.join(notesRoot,"a.md")), "AB exists", fs.readdirSync(notesRoot));
console.log("4 c.md now:", store.read("c.md").parsed.body);

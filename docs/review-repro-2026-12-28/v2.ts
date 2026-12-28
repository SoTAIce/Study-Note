import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const R="/home/user/Study-Note/server/";
const { openDb } = await import(R+"db.ts");
const { NoteStore } = await import(R+"store.ts");
const { Indexer } = await import(R+"indexer.ts");
const { normalizePlan, retargetLinks } = await import(R+"agent-plan.ts");
const { executePlan, undoPlan } = await import(R+"agent-exec.ts");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),"rv-")); const notesRoot=path.join(dataDir,"notes"); fs.mkdirSync(notesRoot);
const store = new NoteStore({ notesRoot, historyDir: path.join(dataDir,".history"), trashDir: path.join(dataDir,".trash") });
const db = openDb(path.join(dataDir,"index.db")); const indexer = new Indexer({db,store});
store.createAt("a.md",{title:"A",body:"aaa\n"});
store.createAt("b.md",{title:"B",body:"bbb\n"});
indexer.reindexAll();
const deps={store,notesRoot,db};
const p = normalizePlan({summary:"t",ops:[{kind:"trash",path:"a.md"},{kind:"edit",path:"b.md",edits:[{find:"bbb",replace:"BBB"}]}]},deps);
const r1 = executePlan({store,indexer,dataDir},p as any);
console.log("exec1",JSON.stringify(r1.results));
// simulate second (racing) execute of same pending plan
const r2 = executePlan({store,indexer,dataDir},p as any);
console.log("exec2",JSON.stringify(r2.results));
const u = undoPlan({store,indexer,dataDir},p as any);
console.log("undo after double exec", JSON.stringify(u), "a exists", fs.existsSync(path.join(notesRoot,"a.md")), "b:", store.read("b.md").parsed.body.trim());
// fresh: single exec then undo; check trash leftovers
const p2 = normalizePlan({summary:"t",ops:[{kind:"trash",path:"b.md"}]},deps);
executePlan({store,indexer,dataDir},p2 as any);
const u2 = undoPlan({store,indexer,dataDir},p2 as any);
console.log("undo2",JSON.stringify(u2),"b restored",fs.existsSync(path.join(notesRoot,"b.md")),"trash entries", fs.readdirSync(path.join(dataDir,".trash")));
// retarget inside code
console.log(retargetLinks("`[[B]]`\n```\n[[B]]\n```\n[[b|x]]","B","New").body);
// undo twice
const u3 = undoPlan({store,indexer,dataDir},p2 as any); console.log("undo again", JSON.stringify(u3));

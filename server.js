const express=require("express"),fs=require("fs"),path=require("path"),crypto=require("crypto"),http=require("http");
const app=express();const server=http.createServer(app);const {Server}=require("socket.io");const io=new Server(server,{cors:{origin:true,credentials:true},maxHttpBufferSize:1e6});app.use(express.json({limit:"2mb"}));app.use(express.static(path.join(__dirname,"public")));
const {Pool}=require("pg");
const SCHEMA="family_business_os";
const blank=()=>({users:[],people:[],departments:[],tasks:[],transactions:[],farms:[],livestock:[],farmLabour:[],permanentAllowances:[],farmInputs:[],mills:[],shops:[],vehicles:[],properties:[],approvals:[],stock:[],suppliers:[],meetings:[],settings:{businessName:"Family Business Group",currency:"MWK"},audit:[]});
let db=blank(), pool=null, dbWrite=Promise.resolve();
function save(){
 if(!pool) return Promise.resolve();
 const snapshot=JSON.stringify(db);
 // Recover the write queue after a transient database error so later saves are not blocked.
 dbWrite=dbWrite.catch(()=>{}).then(()=>pool.query(`INSERT INTO ${SCHEMA}.app_state (id,payload,updated_at) VALUES (1,$1::jsonb,NOW()) ON CONFLICT (id) DO UPDATE SET payload=EXCLUDED.payload,updated_at=NOW()`,[snapshot]));
 return dbWrite;
}
function resetOperationalRecordsOnce(){
 const version=1;
 if(Number(db.settings?.dataResetVersion||0)>=version)return false;
 const preservedUsers=db.users;
 const preservedSettings={...(db.settings||{}),dataResetVersion:version};
 db={...blank(),users:preservedUsers,settings:preservedSettings};
 return true;
}
async function initDatabase(){
 const sourceUrl=process.env.DATABASE_URL;
 const targetUrl=process.env.NEON_DATABASE_URL;
 const makePool=url=>new Pool({connectionString:url,ssl:process.env.DATABASE_SSL==="true"?{rejectUnauthorized:false}:undefined,max:5,idleTimeoutMillis:30000,connectionTimeoutMillis:10000});
 const prepare=async p=>{
  await p.query("SELECT 1");
  await p.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
  await p.query(`CREATE TABLE IF NOT EXISTS ${SCHEMA}.app_state (id integer PRIMARY KEY CHECK (id=1), payload jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT NOW())`);
  await p.query(`CREATE TABLE IF NOT EXISTS ${SCHEMA}.messages (id bigserial PRIMARY KEY, sender_id text NOT NULL, recipient_id text, room text NOT NULL DEFAULT 'family', body text NOT NULL, created_at timestamptz NOT NULL DEFAULT NOW())`);
 };
 if(!targetUrl&&!sourceUrl){
  resetOperationalRecordsOnce();
  console.warn("No persistent database URL configured: temporary in-memory mode.");
  return;
 }
 let source=null, sourcePayload=null, sourceAvailable=false;
 if(sourceUrl){
  source=makePool(sourceUrl);
  try{
   await prepare(source);
   const sr=await source.query(`SELECT payload FROM ${SCHEMA}.app_state WHERE id=1`);
   sourcePayload=sr.rows[0]?.payload||null;
   sourceAvailable=true;
  }catch(e){
   console.error("Previous database unavailable; attempting Neon recovery:",e.message);
   await source.end().catch(()=>{});
   source=null;
  }
 }
 if(!targetUrl){
  if(!sourceAvailable)throw new Error("Existing database unavailable and no Neon recovery database is configured.");
  pool=source;
  if(sourcePayload)db=sourcePayload;
  else await source.query(`INSERT INTO ${SCHEMA}.app_state (id,payload) VALUES (1,$1::jsonb)`,[JSON.stringify(blank())]);
  console.log("Existing PostgreSQL connected.");
  return;
 }
 const target=makePool(targetUrl);
 try{
  await prepare(target);
  const tr=await target.query(`SELECT payload FROM ${SCHEMA}.app_state WHERE id=1`);
  if(tr.rows.length){
   db=tr.rows[0].payload;
  }else if(sourceAvailable&&sourcePayload){
   db=sourcePayload;
   await target.query(`INSERT INTO ${SCHEMA}.app_state (id,payload) VALUES (1,$1::jsonb)`,[JSON.stringify(db)]);
  }else{
   db=blank();
   await target.query(`INSERT INTO ${SCHEMA}.app_state (id,payload) VALUES (1,$1::jsonb)`,[JSON.stringify(db)]);
  }
  if(sourceAvailable){
   const oldMessages=await source.query(`SELECT id,sender_id,recipient_id,room,body,created_at FROM ${SCHEMA}.messages ORDER BY id`);
   for(const m of oldMessages.rows){
    await target.query(`INSERT INTO ${SCHEMA}.messages (id,sender_id,recipient_id,room,body,created_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING`,[m.id,m.sender_id,m.recipient_id,m.room,m.body,m.created_at]);
   }
   await source.end();
  }
  pool=target;
  console.log(sourceAvailable?"Existing family records migrated to Neon; Neon is active.":"Neon database recovered and active; previous database was unavailable.");
 }catch(err){
  await target.end().catch(()=>{});
  if(source)await source.end().catch(()=>{});
  throw err;
 }
}
const id=()=>crypto.randomBytes(12).toString("hex"),hash=(p,s)=>crypto.scryptSync(String(p),s,64).toString("hex");
const safe=u=>({id:u.id,name:u.name,username:u.username,role:u.role,department:u.department,active:u.active});
function createSession(user){const token=id();user.sessions=Array.isArray(user.sessions)?user.sessions:[];user.sessions=user.sessions.filter(s=>s.expiresAt>Date.now());user.sessions.push({token,expiresAt:Date.now()+30*24*60*60*1000});return token}
function findSession(token){return db.users.find(u=>u.active&&Array.isArray(u.sessions)&&u.sessions.some(s=>s.token===token&&s.expiresAt>Date.now()))}
const onlineUsers=new Map();
const messageMemory=[];
io.use((socket,next)=>{const token=String(socket.handshake.auth?.token||"");const user=findSession(token);if(!user)return next(new Error("Authentication required"));socket.user=safe(user);next()});
io.on("connection",socket=>{
 const u=socket.user;socket.join("user:"+u.id);socket.join("family");onlineUsers.set(u.id,{id:u.id,name:u.name,role:u.role,department:u.department,lastSeen:new Date().toISOString()});
 const publish=()=>io.emit("presence:update",Array.from(onlineUsers.values()));publish();socket.emit("presence:list",Array.from(onlineUsers.values()));
 socket.on("chat:send",async payload=>{const body=String(payload?.body||"").trim().slice(0,4000);if(!body)return;const recipientId=payload?.recipientId?String(payload.recipientId):null;const room=recipientId?"direct:"+[u.id,recipientId].sort().join(":"):"family";const msg={senderId:u.id,senderName:u.name,recipientId,room,body,createdAt:new Date().toISOString()};try{if(pool){const q=await pool.query("INSERT INTO "+SCHEMA+".messages(sender_id,recipient_id,room,body) VALUES($1,$2,$3,$4) RETURNING id,created_at",[u.id,recipientId,room,body]);msg.id=q.rows[0].id;msg.createdAt=q.rows[0].created_at.toISOString()}else{msg.id=Date.now()+Math.random();messageMemory.push(msg);if(messageMemory.length>500)messageMemory.shift()}if(recipientId){io.to("user:"+u.id).to("user:"+recipientId).emit("chat:message",msg)}else io.to("family").emit("chat:message",msg)}catch(e){socket.emit("chat:error",{message:"Message could not be saved. Try again."})}});
 socket.on("call:signal",payload=>{const to=String(payload?.to||"");if(to&&to!==u.id)io.to("user:"+to).emit("call:signal",{from:u.id,fromName:u.name,signal:payload.signal,kind:payload.kind||"voice"})});
 socket.on("disconnect",()=>{onlineUsers.delete(u.id);publish()});
});
app.get("/api/communications/messages",auth,async(q,r)=>{try{if(pool){const result=await pool.query("SELECT id,sender_id,recipient_id,room,body,created_at FROM "+SCHEMA+".messages WHERE room='family' OR sender_id=$1 OR recipient_id=$1 ORDER BY created_at DESC LIMIT 100",[q.user.id]);return r.json({messages:result.rows.reverse().map(m=>({id:m.id,senderId:m.sender_id,recipientId:m.recipient_id,room:m.room,body:m.body,createdAt:m.created_at}))})}r.json({messages:messageMemory.filter(m=>m.room==="family"||m.senderId===q.user.id||m.recipientId===q.user.id).slice(-100)})}catch(e){r.status(500).json({error:"Unable to load messages."})}});
function audit(actor,action,entity,entityId,details={}){db.audit.unshift({id:id(),actor,action,entity,entityId,details,at:new Date().toISOString()});db.audit=db.audit.slice(0,5000);save()}
function auth(req,res,next){const token=(req.headers.authorization||"").replace(/^Bearer\s+/i,"");req.user=findSession(token);if(!req.user)return res.status(401).json({error:"Your session expired. Please sign in again."});next()}
function admin(req,res,next){if(!["owner","admin","chairman"].includes(req.user.role))return res.status(403).json({error:"Administrator permission required."});next()}
function route(name,roles,fn){app.post("/api/"+name,auth,(req,res)=>{if(roles&&!roles.includes(req.user.role))return res.status(403).json({error:"Not authorised."});fn(req,res)})}
app.get("/health",(_,r)=>r.json({ok:true,app:"Family Business OS",version:"0.1.0"}));
app.get("/api/status",(_,r)=>r.json({setup:db.users.length===0,business:db.settings.businessName}));
app.post("/api/setup",async(q,r)=>{if(db.users.length)return r.status(409).json({error:"Setup already completed."});const {name,username,password}=q.body;if(!name||!username||!password||password.length<10)return r.status(400).json({error:"Enter name, username and a password of at least 10 characters."});const salt=crypto.randomBytes(16).toString("hex"),u={id:id(),name,username:username.toLowerCase(),salt,passwordHash:hash(password,salt),role:"owner",department:"Executive",active:true,createdAt:new Date().toISOString()};db.users.push(u);const token=createSession(u);try{await save();r.json({token,user:safe(u)})}catch(e){console.error("Setup save failed:",e.message);r.status(503).json({error:"Account could not be saved. Please retry."})}});
app.post("/api/register",async(q,r)=>{if(db.users.length===0)return r.status(403).json({error:"The owner must complete initial setup before members can register."});const {name,username,password,department,phone}=q.body;if(!name||!username||!password||password.length<10)return r.status(400).json({error:"Enter your name, username and a password of at least 10 characters."});const uname=String(username).trim().toLowerCase();if(!/^[a-z0-9._-]{3,30}$/.test(uname))return r.status(400).json({error:"Username must be 3–30 characters: letters, numbers, dots, underscores or hyphens."});if(db.users.some(u=>u.username===uname))return r.status(409).json({error:"That username is already registered."});const salt=crypto.randomBytes(16).toString("hex"),u={id:id(),name:String(name).trim(),username:uname,salt,passwordHash:hash(password,salt),role:"employee",department:String(department||"").trim(),active:true,createdAt:new Date().toISOString()};db.users.push(u);db.people.unshift({id:id(),userId:u.id,name:u.name,position:"Pending assignment",department:u.department,phone:String(phone||""),status:"Active",duties:"Awaiting manager assignment",createdAt:new Date().toISOString()});audit(u.id,"self_register","user",u.id);const token=createSession(u);try{await save();r.status(201).json({token,user:safe(u)})}catch(e){console.error("Registration save failed:",e.message);r.status(503).json({error:"Registration could not be saved. Please retry."})}});
app.patch("/api/profile",auth,(q,r)=>{const allowed=["name","department","phone"];const p=db.people.find(x=>x.userId===q.user.id);if(!p)return r.status(404).json({error:"Your staff profile has not been created."});if(q.body.name){q.user.name=String(q.body.name).trim();p.name=q.user.name;}if(q.body.department!==undefined){q.user.department=String(q.body.department).trim();p.department=q.user.department;}if(q.body.phone!==undefined)p.phone=String(q.body.phone).trim();audit(q.user.id,"update","profile",p.id);save();r.json({user:safe(q.user),profile:p})});
app.post("/api/role-request",auth,(q,r)=>{const requestedRole=String(q.body.role||"").trim();if(!requestedRole||requestedRole===q.user.role)return r.status(400).json({error:"Choose a different position to request."});const req={id:id(),requester:q.user.name,requesterId:q.user.id,department:q.user.department,purpose:"Request to change position/role to "+requestedRole,category:"Role change",requestedRole,status:"Pending",createdAt:new Date().toISOString()};db.approvals.unshift(req);audit(q.user.id,"request_role_change","approvals",req.id);save();r.status(201).json(req)});
app.post("/api/login",async(q,r)=>{const u=db.users.find(x=>x.username===String(q.body.username||"").toLowerCase()&&x.active);if(!u||hash(q.body.password||"",u.salt)!==u.passwordHash)return r.status(401).json({error:"Incorrect username or password."});const token=createSession(u);try{await save();r.json({token,user:safe(u)})}catch(e){console.error("Login session save failed:",e.message);r.status(503).json({error:"Sign-in is temporarily unavailable because the database could not save your session. Your business records have not been deleted. Please try again shortly."})}});
app.post("/api/logout",auth,(q,r)=>{const token=(q.headers.authorization||"").replace(/^Bearer\s+/i,"");q.user.sessions=(q.user.sessions||[]).filter(s=>s.token!==token);save();r.json({ok:true})});
app.get("/api/me",auth,(q,r)=>r.json({user:safe(q.user)}));
app.get("/api/data",auth,(q,r)=>{for(const k of ["livestock","farmLabour","permanentAllowances","farmInputs"])if(!Array.isArray(db[k]))db[k]=[];const {users,...raw}=db;const data={...raw};data.audit=(data.audit||[]).map(entry=>({...entry,actorName:users.find(u=>u.id===entry.actor)?.name||"Former member"}));r.json({...data,users:users.map(safe),me:safe(q.user)})});
app.patch("/api/settings",auth,admin,(q,r)=>{db.settings={...db.settings,...q.body};audit(q.user.id,"update","settings","main");r.json(db.settings)});
app.post("/api/mills/:id/records",auth,(q,r)=>{const mill=db.mills.find(x=>x.id===q.params.id);if(!mill)return r.status(404).json({error:"Maize mill not found."});const sales=Number(q.body.sales||0),expenses=Number(q.body.expenses||0);if(!Number.isFinite(sales)||!Number.isFinite(expenses)||sales<0||expenses<0||(!sales&&!expenses))return r.status(400).json({error:"Enter a sales or expense amount greater than zero."});const record={id:id(),date:new Date().toISOString().slice(0,10),recordedAt:new Date().toISOString(),sales,expenses,note:String(q.body.note||"").slice(0,500),recordedBy:q.user.name,createdBy:q.user.id};mill.records=Array.isArray(mill.records)?mill.records:[];mill.records.unshift(record);mill.updatedAt=new Date().toISOString();audit(q.user.id,"create","mill_daily_record",record.id,{mill:mill.name,sales,expenses});save();r.status(201).json(record)});
const collections=["people","departments","tasks","transactions","farms","livestock","farmLabour","permanentAllowances","farmInputs","mills","shops","vehicles","properties","approvals","stock","suppliers","meetings"];
app.post("/api/shops/:id/records",auth,async(q,r)=>{const shop=db.shops.find(x=>x.id===q.params.id);if(!shop)return r.status(404).json({error:"Shop not found."});const quantityKg=Number(q.body.quantityKg||0),quantitySupplied=Number(q.body.quantitySupplied||0),quantityRemaining=quantitySupplied-quantityKg,pricePerKg=Number(q.body.pricePerKg||0),costPerKg=Number(q.body.costPerKg||0),allowance=Number(q.body.allowance||0),otherExpenses=Number(q.body.otherExpenses||0),amountSent=Number(q.body.amountSent||0),shopkeeperName=String(q.body.shopkeeperName||q.body.employeeName||"").trim(),shopkeeperPhone=String(q.body.shopkeeperPhone||"").trim(),supplierName=String(q.body.supplierName||"").trim(),supplierPhone=String(q.body.supplierPhone||"").trim(),cropName=String(q.body.cropName||"").trim(),recordDate=String(q.body.date||"").trim();if(!/^\d{4}-\d{2}-\d{2}$/.test(recordDate)||Number.isNaN(Date.parse(recordDate+"T12:00:00Z")))return r.status(400).json({error:"Choose a valid record date."});const nums=[quantityKg,quantitySupplied,pricePerKg,costPerKg,allowance,otherExpenses,amountSent];if(!shopkeeperName||!supplierName||!cropName)return r.status(400).json({error:"Enter the shop keeper name, supplier name and crop supplied."});if(nums.some(x=>!Number.isFinite(x)||x<0)||quantityKg<=0||quantitySupplied<=0||pricePerKg<=0)return r.status(400).json({error:"Enter valid supplied and sold quantities in kg, a selling price per kg, and costs of zero or greater."});if(quantityKg>quantitySupplied)return r.status(400).json({error:"Quantity sold cannot be greater than the quantity supplied. Check the quantities entered."});const sales=quantityKg*pricePerKg,costOfGoods=quantityKg*costPerKg,expenses=costOfGoods+allowance+otherExpenses,profitOrLoss=sales-expenses;const record={id:id(),date:recordDate,recordedAt:new Date().toISOString(),shopkeeperName,shopkeeperPhone,supplierName,supplierPhone,cropName,quantitySupplied,quantityKg,quantityRemaining,pricePerKg,costPerKg,costOfGoods,allowance,otherExpenses,amountSent,accountName:String(q.body.accountName||"").trim().slice(0,160),sales,expenses,profitOrLoss,note:String(q.body.note||"").slice(0,500),recordedBy:q.user.name,createdBy:q.user.id};shop.records=Array.isArray(shop.records)?shop.records:[];shop.records.unshift(record);shop.updatedAt=new Date().toISOString();audit(q.user.id,"create","shop_daily_record",record.id,{shop:shop.name,shopkeeperName,supplierName,cropName,quantitySupplied,quantityKg,quantityRemaining,sales,expenses,profitOrLoss,accountName:record.accountName});try{await save();r.status(201).json(record)}catch(e){console.error("Shop record save failed:",e.message);r.status(500).json({error:"Daily shop record could not be saved. Please retry."})}});
app.delete("/api/shops/:id/records/:recordId",auth,async(q,r)=>{const shop=db.shops.find(x=>x.id===q.params.id);if(!shop)return r.status(404).json({error:"Shop not found."});const records=Array.isArray(shop.records)?shop.records:[];const i=records.findIndex(x=>x.id===q.params.recordId);if(i<0)return r.status(404).json({error:"Daily shop record not found."});const [record]=records.splice(i,1);shop.updatedAt=new Date().toISOString();audit(q.user.id,"delete","shop_daily_record",record.id,{shop:shop.name,employeeName:record.employeeName||"Unknown"});try{await save();r.json({ok:true})}catch(e){console.error("Shop record deletion failed:",e.message);r.status(500).json({error:"Daily shop record could not be deleted. Please retry."})}});
app.delete("/api/mills/:id/records/:recordId",auth,async(q,r)=>{const mill=db.mills.find(x=>x.id===q.params.id);if(!mill)return r.status(404).json({error:"Maize mill not found."});const records=Array.isArray(mill.records)?mill.records:[];const i=records.findIndex(x=>x.id===q.params.recordId);if(i<0)return r.status(404).json({error:"Daily record not found."});const [record]=records.splice(i,1);mill.updatedAt=new Date().toISOString();audit(q.user.id,"delete","mill_daily_record",record.id,{mill:mill.name,recordedBy:record.recordedBy||"Unknown"});try{await save();r.json({ok:true})}catch(e){console.error("Mill record deletion failed:",e.message);r.status(500).json({error:"Daily record could not be deleted. Please retry."})}});
// Delete a shop together with its embedded daily records and stock items assigned to that shop.\napp.delete("/api/shops/:id",auth,async(q,r)=>{const i=db.shops.findIndex(x=>x.id===q.params.id);if(i<0)return r.status(404).json({error:"Shop not found."});const [shop]=db.shops.splice(i,1);const linked=(db.stock||[]).filter(x=>String(x.businessUnit||"").trim().toLowerCase()===String(shop.name||"").trim().toLowerCase());db.stock=(db.stock||[]).filter(x=>String(x.businessUnit||"").trim().toLowerCase()!==String(shop.name||"").trim().toLowerCase());audit(q.user.id,"delete","shop",shop.id,{shop:shop.name,dailyRecords:(shop.records||[]).length,stockItems:linked.length});try{await save();r.json({ok:true,deletedDailyRecords:(shop.records||[]).length,deletedStockItems:linked.length})}catch(e){console.error("Shop deletion failed:",e.message);r.status(500).json({error:"Shop and linked records could not be deleted. Please retry."})}});\n// All authenticated members can contribute to and update shared company records.
// Any signed-in member may remove a mistakenly entered shared record; deletions are audit-logged.
collections.forEach(c=>{
 app.post("/api/"+c,auth,async(q,r)=>{
  let item={...q.body,id:id(),createdAt:new Date().toISOString(),createdBy:q.user.id,updatedAt:new Date().toISOString(),updatedBy:q.user.id};
  if(c==="transactions")item.status=item.status||"recorded";
  if(c==="approvals")item.status=item.status||"pending";
  if(!Array.isArray(db[c]))db[c]=[];db[c].unshift(item);
  audit(q.user.id,"create",c,item.id);
  try{await save();r.status(201).json(item)}catch(e){console.error("Record save failed:",e.message);r.status(500).json({error:"Record could not be saved. Please retry."})}
 });
 app.patch("/api/"+c+"/:id",auth,async(q,r)=>{
  const x=db[c].find(v=>v.id===q.params.id);
  if(!x)return r.status(404).json({error:"Record not found."});
  Object.assign(x,q.body,{updatedAt:new Date().toISOString(),updatedBy:q.user.id});
  audit(q.user.id,"update",c,x.id);
  try{await save();r.json(x)}catch(e){console.error("Record update failed:",e.message);r.status(500).json({error:"Record could not be updated. Please retry."})}
 });
 app.delete("/api/"+c+"/:id",auth,async(q,r)=>{
  const i=db[c].findIndex(v=>v.id===q.params.id);
  if(i<0)return r.status(404).json({error:"Record not found."});
  const [x]=db[c].splice(i,1);audit(q.user.id,"delete",c,x.id);
  try{await save();r.json({ok:true})}catch(e){console.error("Record deletion failed:",e.message);r.status(500).json({error:"Record could not be deleted. Please retry."})}
 });
});
app.post("/api/users",auth,admin,(q,r)=>{const {name,username,password,role,department,salary}=q.body;if(!name||!username||!password||password.length<10)return r.status(400).json({error:"Name, username and password (10+ characters) are required."});if(db.users.some(u=>u.username===username.toLowerCase()))return r.status(409).json({error:"Username already exists."});const salt=crypto.randomBytes(16).toString("hex"),u={id:id(),name,username:username.toLowerCase(),salt,passwordHash:hash(password,salt),role:role||"employee",department:department||"",active:true,createdAt:new Date().toISOString()};db.users.push(u);if(salary)db.people.unshift({id:id(),name,position:role||"Employee",department:department||"",salary:Number(salary),employmentType:"Family employee",userId:u.id,createdAt:new Date().toISOString()});audit(q.user.id,"create","user",u.id);r.status(201).json(safe(u))});
app.patch("/api/users/:id",auth,admin,(q,r)=>{const u=db.users.find(x=>x.id===q.params.id);if(!u)return r.status(404).json({error:"User not found."});for(const k of ["name","role","department","active"])if(q.body[k]!==undefined)u[k]=q.body[k];if(q.body.password){if(q.body.password.length<10)return r.status(400).json({error:"Password must be at least 10 characters."});u.salt=crypto.randomBytes(16).toString("hex");u.passwordHash=hash(q.body.password,u.salt)}audit(q.user.id,"update","user",u.id);r.json(safe(u))});
app.get("/api/export",auth,admin,(q,r)=>{r.setHeader("Content-Disposition","attachment; filename=family-business-backup.json");r.json(db)});
app.post("/api/import",auth,admin,(q,r)=>{if(!q.body||!Array.isArray(q.body.people)||!q.body.settings)return r.status(400).json({error:"Invalid backup file."});const users=db.users;db={...blank(),...q.body,users};audit(q.user.id,"import","backup","main");r.json({ok:true})});
app.get("/api/audit",auth,(q,r)=>r.json({audit:db.audit.slice(0,500).map(entry=>({...entry,actorName:db.users.find(u=>u.id===entry.actor)?.name||"Former member"}))}));
app.get("*",(q,r)=>r.sendFile(path.join(__dirname,"public","index.html")));
initDatabase().then(()=>{server.listen(process.env.PORT||10000,"0.0.0.0",()=>console.log("Family Business OS running with live presence and calling"));}).catch(err=>{console.error("Database startup failed:",err.message);process.exit(1)});

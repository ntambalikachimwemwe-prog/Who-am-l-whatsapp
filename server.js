const express=require("express"),fs=require("fs"),path=require("path"),crypto=require("crypto");
const app=express();app.use(express.json({limit:"2mb"}));app.use(express.static(path.join(__dirname,"public")));
const {Pool}=require("pg");
const SCHEMA="family_business_os";
const blank=()=>({users:[],people:[],departments:[],tasks:[],transactions:[],farms:[],mills:[],shops:[],vehicles:[],properties:[],approvals:[],stock:[],suppliers:[],meetings:[],settings:{businessName:"Family Business Group",currency:"MWK"},audit:[]});
let db=blank(), pool=null, dbWrite=Promise.resolve();
function save(){
 if(!pool) return;
 const snapshot=JSON.stringify(db);
 dbWrite=dbWrite.then(()=>pool.query(`INSERT INTO ${SCHEMA}.app_state (id,payload,updated_at) VALUES (1,$1::jsonb,NOW()) ON CONFLICT (id) DO UPDATE SET payload=EXCLUDED.payload,updated_at=NOW()`,[snapshot]));
}
app.use((req,res,next)=>{
 const sendJson=res.json.bind(res);
 res.json=(body)=>{
  dbWrite.then(()=>sendJson(body)).catch(err=>{
   console.error("Database write failed:",err.message);
   if(!res.headersSent) res.status(500).end("Database write failed. Please retry.");
  });
  return res;
 };
 next();
});
async function initDatabase(){
 if(!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required. Add the Render PostgreSQL Internal URL to this service's environment variables.");
 pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.DATABASE_SSL==="true"?{rejectUnauthorized:false}:undefined,max:5,idleTimeoutMillis:30000,connectionTimeoutMillis:10000});
 await pool.query("SELECT 1");
 await pool.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
 await pool.query(`CREATE TABLE IF NOT EXISTS ${SCHEMA}.app_state (id integer PRIMARY KEY CHECK (id=1), payload jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT NOW())`);
 const result=await pool.query(`SELECT payload FROM ${SCHEMA}.app_state WHERE id=1`);
 if(result.rows.length) db=result.rows[0].payload;
 else await pool.query(`INSERT INTO ${SCHEMA}.app_state (id,payload) VALUES (1,$1::jsonb)`,[JSON.stringify(blank())]);
 console.log("PostgreSQL connected; dedicated schema ready.");
}
const id=()=>crypto.randomBytes(12).toString("hex"),hash=(p,s)=>crypto.scryptSync(String(p),s,64).toString("hex");
const safe=u=>({id:u.id,name:u.name,username:u.username,role:u.role,department:u.department,active:u.active});
const sessions=new Map();
function audit(actor,action,entity,entityId,details={}){db.audit.unshift({id:id(),actor,action,entity,entityId,details,at:new Date().toISOString()});db.audit=db.audit.slice(0,5000);save()}
function auth(req,res,next){const token=(req.headers.authorization||"").replace(/^Bearer\s+/i,""),s=sessions.get(token);if(!s)return res.status(401).json({error:"Please sign in."});req.user=db.users.find(u=>u.id===s);if(!req.user)return res.status(401).json({error:"Session expired."});next()}
function admin(req,res,next){if(!["owner","admin","chairman"].includes(req.user.role))return res.status(403).json({error:"Administrator permission required."});next()}
function route(name,roles,fn){app.post("/api/"+name,auth,(req,res)=>{if(roles&&!roles.includes(req.user.role))return res.status(403).json({error:"Not authorised."});fn(req,res)})}
app.get("/health",(_,r)=>r.json({ok:true,app:"Family Business OS",version:"0.1.0"}));
app.get("/api/status",(_,r)=>r.json({setup:db.users.length===0,business:db.settings.businessName}));
app.post("/api/setup",(q,r)=>{if(db.users.length)return r.status(409).json({error:"Setup already completed."});const {name,username,password}=q.body;if(!name||!username||!password||password.length<10)return r.status(400).json({error:"Enter name, username and a password of at least 10 characters."});const salt=crypto.randomBytes(16).toString("hex"),u={id:id(),name,username:username.toLowerCase(),salt,passwordHash:hash(password,salt),role:"owner",department:"Executive",active:true,createdAt:new Date().toISOString()};db.users.push(u);save();const token=id();sessions.set(token,u.id);r.json({token,user:safe(u)})});
app.post("/api/login",(q,r)=>{const u=db.users.find(x=>x.username===String(q.body.username||"").toLowerCase()&&x.active);if(!u||hash(q.body.password||"",u.salt)!==u.passwordHash)return r.status(401).json({error:"Incorrect username or password."});const token=id();sessions.set(token,u.id);r.json({token,user:safe(u)})});
app.post("/api/logout",auth,(q,r)=>{sessions.forEach((v,k)=>{if(v===q.user.id)sessions.delete(k)});r.json({ok:true})});
app.get("/api/me",auth,(q,r)=>r.json({user:safe(q.user)}));
app.get("/api/data",auth,(q,r)=>{const {users,...raw}=db;const data={...raw};if(!["owner","admin","chairman","manager"].includes(q.user.role)){data.transactions=[];data.approvals=[];data.audit=[];data.people=data.people.filter(p=>p.userId===q.user.id||String(p.name||"").toLowerCase()===q.user.name.toLowerCase()).map(p=>({...p,salary:p.salary}));data.suppliers=[];data.stock=[];}r.json({...data,users:users.map(safe),me:safe(q.user)})});
app.patch("/api/settings",auth,admin,(q,r)=>{db.settings={...db.settings,...q.body};audit(q.user.id,"update","settings","main");r.json(db.settings)});
const collections=["people","departments","tasks","transactions","farms","mills","shops","vehicles","properties","approvals","stock","suppliers","meetings"];
collections.forEach(c=>{
 app.post("/api/"+c,auth,(q,r)=>{const item={...q.body,id:id(),createdAt:new Date().toISOString(),createdBy:q.user.id,updatedAt:new Date().toISOString()};if(c==="transactions")item.status=item.status||"recorded";if(c==="approvals")item.status="pending";db[c].unshift(item);audit(q.user.id,"create",c,item.id);r.status(201).json(item)});
 app.patch("/api/"+c+"/:id",auth,(q,r)=>{const x=db[c].find(v=>v.id===q.params.id);if(!x)return r.status(404).json({error:"Record not found."});Object.assign(x,q.body,{updatedAt:new Date().toISOString()});audit(q.user.id,"update",c,x.id);r.json(x)});
 app.delete("/api/"+c+"/:id",auth,admin,(q,r)=>{const i=db[c].findIndex(v=>v.id===q.params.id);if(i<0)return r.status(404).json({error:"Record not found."});const [x]=db[c].splice(i,1);audit(q.user.id,"delete",c,x.id);r.json({ok:true})});
});
app.post("/api/users",auth,admin,(q,r)=>{const {name,username,password,role,department,salary}=q.body;if(!name||!username||!password||password.length<10)return r.status(400).json({error:"Name, username and password (10+ characters) are required."});if(db.users.some(u=>u.username===username.toLowerCase()))return r.status(409).json({error:"Username already exists."});const salt=crypto.randomBytes(16).toString("hex"),u={id:id(),name,username:username.toLowerCase(),salt,passwordHash:hash(password,salt),role:role||"employee",department:department||"",active:true,createdAt:new Date().toISOString()};db.users.push(u);if(salary)db.people.unshift({id:id(),name,position:role||"Employee",department:department||"",salary:Number(salary),employmentType:"Family employee",userId:u.id,createdAt:new Date().toISOString()});audit(q.user.id,"create","user",u.id);r.status(201).json(safe(u))});
app.patch("/api/users/:id",auth,admin,(q,r)=>{const u=db.users.find(x=>x.id===q.params.id);if(!u)return r.status(404).json({error:"User not found."});for(const k of ["name","role","department","active"])if(q.body[k]!==undefined)u[k]=q.body[k];if(q.body.password){if(q.body.password.length<10)return r.status(400).json({error:"Password must be at least 10 characters."});u.salt=crypto.randomBytes(16).toString("hex");u.passwordHash=hash(q.body.password,u.salt)}audit(q.user.id,"update","user",u.id);r.json(safe(u))});
app.get("/api/export",auth,(q,r)=>{r.setHeader("Content-Disposition","attachment; filename=family-business-backup.json");r.json(db)});
app.post("/api/import",auth,admin,(q,r)=>{if(!q.body||!Array.isArray(q.body.people)||!q.body.settings)return r.status(400).json({error:"Invalid backup file."});const users=db.users;db={...blank(),...q.body,users};audit(q.user.id,"import","backup","main");r.json({ok:true})});
app.get("/api/audit",auth,admin,(q,r)=>r.json({audit:db.audit.slice(0,500)}));
app.get("*",(q,r)=>r.sendFile(path.join(__dirname,"public","index.html")));
initDatabase().then(()=>{app.listen(process.env.PORT||10000,"0.0.0.0",()=>console.log("Family Business OS running"));}).catch(err=>{console.error("Database startup failed:",err.message);process.exit(1)});

(()=>{
let started=false,socket=null,users=[],online=[],selected=null,messages=[],pc=null,stream=null,incoming=null,kind="voice",callPeer=null,pendingIce=[];
const token=()=>localStorage.getItem("fbos_token");
const safe=s=>String(s||"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
async function get(url){const r=await fetch(url,{headers:{Authorization:"Bearer "+token()}});if(!r.ok)throw Error("Request failed");return r.json()}
function mount(){if(document.getElementById("commDock"))return;const d=document.createElement("div");d.id="commDock";d.className="comm-dock";d.innerHTML='<button id="commToggle" class="comm-toggle">● Live family <span id="commCount">0</span></button><section id="commPanel" class="comm-panel hidden"><header class="comm-head"><div><b>Family communication</b><small id="commStatus">Connecting…</small></div><button id="commClose" class="comm-close">×</button></header><div class="comm-layout"><aside class="comm-people"><button class="comm-person active" id="familyRoom">👥 Family group</button><div id="commPeople"></div></aside><div class="comm-chat"><div class="comm-chat-head"><b id="commRoomTitle">Family group</b><div><button id="voiceCall">☎</button><button id="videoCall">▣</button></div></div><div id="commMessages" class="comm-messages"></div><form id="commForm" class="comm-compose"><input id="commInput" maxlength="4000" placeholder="Write a message…"><button>Send</button></form></div></div><div id="commCallBar" class="comm-callbar hidden"></div><video id="commRemote" autoplay playsinline></video><video id="commLocal" autoplay muted playsinline></video></section>';document.body.appendChild(d);const warning=document.createElement("div");warning.className="comm-test-warning";warning.textContent="TEST MODE · Database connection pending. Records and messages may be lost when the service restarts.";document.body.insertBefore(warning,document.body.firstChild);document.getElementById("commToggle").onclick=()=>document.getElementById("commPanel").classList.toggle("hidden");document.getElementById("commClose").onclick=()=>document.getElementById("commPanel").classList.add("hidden");document.getElementById("familyRoom").onclick=()=>{selected=null;document.getElementById("commRoomTitle").textContent="Family group";document.querySelectorAll(".comm-person").forEach(x=>x.classList.remove("active"));document.getElementById("familyRoom").classList.add("active");drawMessages()};document.getElementById("commForm").onsubmit=e=>{e.preventDefault();const i=document.getElementById("commInput");if(i.value.trim())socket.emit("chat:send",{body:i.value.trim(),recipientId:selected});i.value=""};document.getElementById("voiceCall").onclick=()=>startCall("voice");document.getElementById("videoCall").onclick=()=>startCall("video")}
function drawPresence(){document.getElementById("commCount").textContent=online.length+" online";document.getElementById("commStatus").textContent=socket&&socket.connected?"Live · "+online.length+" online":"Reconnecting…";const box=document.getElementById("commPeople");box.innerHTML="";users.filter(u=>u.id!==window.commMe?.id).forEach(u=>{const b=document.createElement("button");b.className="comm-person"+(selected===u.id?" active":"");const on=online.some(x=>x.id===u.id);b.innerHTML='<span class="presence-dot '+(on?"on":"")+'"></span>'+safe(u.name)+'<small>'+(on?"Online":"Offline")+'</small>';b.onclick=()=>{selected=u.id;document.getElementById("commRoomTitle").textContent=u.name;document.querySelectorAll(".comm-person").forEach(x=>x.classList.remove("active"));b.classList.add("active");drawMessages()};box.appendChild(b)})}
function drawMessages(){const box=document.getElementById("commMessages");if(!box)return;const room=selected?"direct:"+[selected,window.commMe.id].sort().join(":"):"family";box.innerHTML=messages.filter(m=>m.room===room).map(m=>'<div class="comm-msg '+(m.senderId===window.commMe.id?"mine":"")+'"><small>'+safe(m.senderName||users.find(u=>u.id===m.senderId)?.name||"Member")+'</small><p>'+safe(m.body)+'</p><time>'+new Date(m.createdAt).toLocaleString()+'</time></div>').join("")||'<div class="comm-empty">No messages yet. Start the conversation.</div>';box.scrollTop=box.scrollHeight}
function send(to,type,s){socket.emit("call:signal",{to:to,kind:type,signal:s})}
function bar(html){const b=document.getElementById("commCallBar");b.innerHTML=html;b.classList.remove("hidden")}
async function media(k){
 if(!window.isSecureContext)throw Error("Calls require the secure HTTPS portal.");
 if(!navigator.mediaDevices?.getUserMedia)throw Error("This browser does not support microphone access. Open the portal in Chrome.");
 stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true},video:k==="video"});
 const v=document.getElementById("commLocal");v.srcObject=stream;v.muted=true;v.playsInline=true;v.classList.toggle("hidden",k!=="video");try{await v.play()}catch(e){}
}
function peer(to){
 const iceServers=[
  {urls:"stun:stun.l.google.com:19302"},
  {urls:"stun:openrelay.metered.ca:80"},
  {urls:"turn:openrelay.metered.ca:80",username:"openrelayproject",credential:"openrelayproject"},
  {urls:"turn:openrelay.metered.ca:443",username:"openrelayproject",credential:"openrelayproject"},
  {urls:"turn:openrelay.metered.ca:443?transport=tcp",username:"openrelayproject",credential:"openrelayproject"}
 ];
 pc=new RTCPeerConnection({iceServers,iceCandidatePoolSize:10});
 stream.getTracks().forEach(t=>pc.addTrack(t,stream));
 pc.onicecandidate=e=>{if(e.candidate)send(to,kind,e.candidate)};
 pc.ontrack=async e=>{
  const v=document.getElementById("commRemote");
  v.srcObject=e.streams&&e.streams[0]?e.streams[0]:new MediaStream([e.track]);
  v.muted=false;v.volume=1;v.classList.remove("hidden");
  try{await v.play()}catch(err){console.warn("Remote playback needs user interaction",err)}
 };
 pc.onconnectionstatechange=()=>{
  const st=pc&&pc.connectionState;
  if(st==="connected")bar("Connected · "+(kind==="video"?"Video call":"Voice call")+' <button id="endCall">End call</button>');
  else if(st==="failed")bar('Connection failed. Check both internet connections and try again. <button id="endCall">End call</button>');
  else if(st==="disconnected")bar('Connection interrupted · trying to reconnect… <button id="endCall">End call</button>');
  const b=document.getElementById("endCall");if(b)b.onclick=()=>end(true);
 };
 pc.oniceconnectionstatechange=()=>{if(pc&&pc.iceConnectionState==="failed"){try{pc.restartIce()}catch(e){console.warn(e)}}};
}
async function startCall(k){
 if(!selected)return alert("Select an individual family member first. Group calling is not available yet.");
 if(!socket?.connected)return alert("The live connection is offline. Wait until the status says Live, then try again.");
 if(pc||incoming)return alert("A call is already active. End it before starting another.");
 try{kind=k;callPeer=selected;await media(k);peer(selected);const offer=await pc.createOffer();await pc.setLocalDescription(offer);send(selected,k,{type:"offer",sdp:offer.sdp});bar("Calling "+safe(users.find(u=>u.id===selected)?.name||"member")+"… Waiting for answer. <button id=\"endCall\">End call</button>");document.getElementById("endCall").onclick=()=>end(true)}
 catch(e){alert("Call could not start: "+(e.name==="NotAllowedError"?"Allow microphone"+(k==="video"?" and camera":"")+" permission in Chrome, then try again.":e.message));end(false)}
}
async function accept(){try{kind=incoming.kind||"voice";callPeer=incoming.from;await media(kind);peer(incoming.from);if(!incoming.signal||incoming.signal.type!=="offer"||typeof incoming.signal.sdp!=="string"||!incoming.signal.sdp.startsWith("v="))throw Error("The incoming call offer was invalid. Please end the call and try again.");await pc.setRemoteDescription({type:"offer",sdp:incoming.signal.sdp});for(const candidate of pendingIce.splice(0))await pc.addIceCandidate(candidate);const a=await pc.createAnswer();await pc.setLocalDescription(a);send(incoming.from,kind,{type:"answer",sdp:a.sdp});bar("In call with "+safe(incoming.fromName)+' <button id="endCall">End call</button>');document.getElementById("endCall").onclick=()=>end(true);incoming=null}catch(e){alert(e.message);end(false)}}
async function signalEvent(p){const s=p.signal;if(s?.type==="offer"){incoming=p;bar("Incoming "+safe(p.kind)+" call from "+safe(p.fromName)+' <button id="answerCall">Answer</button><button id="declineCall">Decline</button>');document.getElementById("answerCall").onclick=accept;document.getElementById("declineCall").onclick=()=>{send(p.from,"hangup",{});incoming=null;document.getElementById("commCallBar").classList.add("hidden")};return}if(s?.type==="answer"&&pc){if(typeof s.sdp!=="string"||!s.sdp.startsWith("v=")){console.error("Invalid call answer SDP",s);end(false);return}await pc.setRemoteDescription({type:"answer",sdp:s.sdp});for(const candidate of pendingIce.splice(0))await pc.addIceCandidate(candidate)}else if(s?.candidate&&pc){const candidate=new RTCIceCandidate(s);if(pc.remoteDescription)await pc.addIceCandidate(candidate);else pendingIce.push(candidate)}else if(p.kind==="hangup")end(false)}
function end(notify){pendingIce=[];const to=callPeer||selected||incoming?.from;if(notify&&to)send(to,"hangup",{});if(pc)pc.close();pc=null;if(stream)stream.getTracks().forEach(t=>t.stop());stream=null;incoming=null;callPeer=null;["commRemote","commLocal"].forEach(id=>{const v=document.getElementById(id);v.srcObject=null;v.classList.add("hidden")});document.getElementById("commCallBar")?.classList.add("hidden")}
async function start(){if(started||!token()||document.getElementById("app")?.classList.contains("hidden"))return;started=true;mount();try{const d=await get("/api/data");window.commMe=d.me;users=d.users||[];const old=await get("/api/communications/messages");messages=old.messages||[];drawMessages();socket=io({auth:{token:token()}});socket.on("connect",drawPresence);socket.on("disconnect",drawPresence);socket.on("connect_error",e=>document.getElementById("commStatus").textContent=e.message);socket.on("presence:list",v=>{online=v;drawPresence()});socket.on("presence:update",v=>{online=v;drawPresence()});socket.on("chat:message",m=>{messages.push(m);drawMessages()});socket.on("call:signal",p=>{signalEvent(p).catch(e=>{console.error("Call signalling error",e);bar("Call setup error: "+safe(e.message));end(false)})});socket.on("chat:error",e=>alert(e.message));drawPresence()}catch(e){started=false;console.error(e)}}
setInterval(start,1000);
})();
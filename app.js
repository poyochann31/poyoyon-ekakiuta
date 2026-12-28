/* ぽよよん絵描き歌 / 専用Supabaseプロジェクト用 */
(() => {
  "use strict";
  const cfg = window.POYO_CONFIG || {};
  const view = document.getElementById("view");
  const modalRoot = document.getElementById("modal-root");
  const $ = (s, root=document) => root.querySelector(s);
  const esc = (v="") => String(v).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const trim = v => String(v ?? "").trim();
  const roomPattern = /^\d{8}$/;
  let db, currentRoom=null, currentParticipant=null, localSubmission=null;
  let roomChannel=null, roomSubmissions=[], roomLogs=[], currentMode="home";
  let canvas=null, ctx=null, drawing=false, strokes=[], activeStroke=null;
  let busy=false;

  function show(html){ view.innerHTML=html; }
  function loading(message="読み込み中…"){ show(`<div class="loading">${esc(message)}</div>`); }
  function modal(message,title="確認",buttons=[{label:"OK",value:true}]){
    return new Promise(resolve=>{
      modalRoot.innerHTML=`<div class="modal-backdrop"><div class="modal"><h2>${esc(title)}</h2><p>${esc(message)}</p><div class="modal-actions">${buttons.map((b,i)=>`<button class="${b.secondary?"secondary":""}" data-choice="${i}">${esc(b.label)}</button>`).join("")}</div></div></div>`;
      modalRoot.querySelectorAll("button").forEach((b,i)=>b.onclick=()=>{modalRoot.innerHTML="";resolve(buttons[i].value)});
    });
  }
  function toast(message){ return modal(message,"お知らせ"); }
  function normalizeDigits(value){return String(value).replace(/[０-９]/g,c=>String.fromCharCode(c.charCodeAt(0)-0xFEE0)).replace(/\D/g,"").slice(0,8);}
  function jstMonthStart(){
    const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Tokyo",year:"numeric",month:"2-digit"}).formatToParts(new Date());
    const year=parts.find(p=>p.type==="year").value;
    const month=parts.find(p=>p.type==="month").value;
    return `${year}-${month}-01`;
  }
  function cleanupRoomChannel(){
    if(roomChannel){db.removeChannel(roomChannel);roomChannel=null;}
  }

  function home(){
    cleanupRoomChannel(); currentRoom=null; currentParticipant=null; localSubmission=null;
    currentMode="home";
    show(`<div class="welcome center"><div class="welcome-title">ぽよよん絵描き歌にご参加</div><div>ありがとうございます💜</div></div>
      <div class="actions"><button id="join-start">参加</button><button class="secondary" id="collection-start">コレクションを見る</button></div>
      <div class="member-list"><h2>今月参加のメンバー✨️</h2><div id="monthly-members" class="member-names"><span class="help">読み込み中…</span></div></div>`);
    $("#join-start").onclick=joinForm;
    $("#collection-start").onclick=collectionGate;
    loadMonthlyMembers();
  }
  async function loadMonthlyMembers(){
    const target=$("#monthly-members"); if(!target)return;
    const {data,error}=await db.from("monthly_members").select("name").eq("month_start",jstMonthStart()).order("name");
    if(!$("#monthly-members"))return;
    if(error){$("#monthly-members").textContent="参加メンバーを読み込めませんでした";return;}
    $("#monthly-members").innerHTML=data?.length?data.map(x=>`<span>${esc(x.name)}</span>`).join(""):`<span class="help">まだ参加メンバーはいません</span>`;
  }

  function joinForm(){
    currentMode="join-form";
    show(`<h1>参加する</h1>
      <div class="field"><label for="room-number">ルーム番号（8桁）</label><input id="room-number" inputmode="numeric" maxlength="8" placeholder="例：26122901"><div class="help">日付6桁＋問題番号2桁</div></div>
      <div class="field"><label for="participant-name">名前</label><input id="participant-name" placeholder="名前を入力"></div>
      <div class="actions"><button id="gogo" disabled>GOGO♪</button><button class="secondary" id="back-home">戻る</button></div>`);
    const room=$("#room-number"), name=$("#participant-name"), go=$("#gogo");
    function validate(){
      const n=trim(name.value);
      go.disabled=!(n==="ぽよよん" || (roomPattern.test(room.value)&&n.length>0));
    }
    room.addEventListener("input",()=>{room.value=normalizeDigits(room.value);validate();});
    name.addEventListener("input",validate);
    $("#back-home").onclick=home;
    go.onclick=()=>{
      const n=trim(name.value);
      if(n==="ぽよよん"){hostHome();return;}
      if(roomPattern.test(room.value)&&n)enterRoom(room.value,n);
    };
  }

  async function ensureRoom(number){
    const {data,error}=await db.rpc("get_or_create_active_room",{p_room_number:number});
    if(error)throw error;
    // Supabase returns a composite row as an object in the supported RPC response.
    const room=Array.isArray(data)?data[0]:data;
    if(!room?.id)throw new Error("ルーム情報を取得できませんでした。");
    return room;
  }
  async function enterRoom(number,name){
    loading("ルームに入室しています…");
    try{
      const room=await ensureRoom(number);
      currentRoom=room;
      if(room.status==="announced"){currentParticipant=null;await showRoomClosed();return;}
      const {data:person,error}=await db.rpc("get_or_create_participant",{p_room_id:room.id,p_name:name});
      if(error)throw error;
      currentParticipant=Array.isArray(person)?person[0]:person;
      if(!currentParticipant?.id)throw new Error("参加者情報を取得できませんでした。");
      await db.from("room_logs").upsert(
        {room_id:room.id,participant_id:currentParticipant.id,name:currentParticipant.name},
        {onConflict:"room_id,participant_id",ignoreDuplicates:true}
      );
      const {data:sub,error:subError}=await db.from("submissions").select("*").eq("participant_id",currentParticipant.id).maybeSingle();
      if(subError)throw subError;
      localSubmission=sub||null;
      await refreshRoomData();
      subscribeRoom();
      if(currentRoom.status==="announced"){await showRoomClosed();return;}
      if(localSubmission && localSubmission.answer_text!==null){completeScreen();}
      else if(localSubmission){answerScreen();}
      else{drawScreen();}
    }catch(e){
      console.error(e);
      show(`<h1>入室できませんでした</h1><p>${esc(e.message||"通信エラー")}</p><button id="retry-home">最初に戻る</button>`);
      $("#retry-home").onclick=home;
    }
  }
  async function refreshRoomData(){
    const roomId=currentRoom.id;
    const [subs,logs,room]=await Promise.all([
      db.from("submissions").select("*").eq("room_id",roomId).order("submitted_at",{ascending:true}),
      db.from("room_logs").select("*").eq("room_id",roomId).order("created_at",{ascending:true}),
      db.from("rooms").select("*").eq("id",roomId).single()
    ]);
    if(subs.error||logs.error||room.error)throw (subs.error||logs.error||room.error);
    roomSubmissions=subs.data||[]; roomLogs=logs.data||[]; currentRoom=room.data;
  }
  function subscribeRoom(){
    cleanupRoomChannel();
    const id=currentRoom.id;
    roomChannel=db.channel(`poyoyon-room-${id}`)
      .on("postgres_changes",{event:"*",schema:"public",table:"submissions",filter:`room_id=eq.${id}`},async()=>{
        try{await refreshRoomData();if(currentMode==="gallery")renderGallery();if(currentMode==="host-room")hostRoomScreen();}
        catch(e){console.error(e);}
      })
      .on("postgres_changes",{event:"*",schema:"public",table:"room_logs",filter:`room_id=eq.${id}`},async()=>{
        try{await refreshRoomData();if(currentMode==="draw")renderLogs();if(currentMode==="host-room")hostRoomScreen();}
        catch(e){console.error(e);}
      })
      .on("postgres_changes",{event:"UPDATE",schema:"public",table:"rooms",filter:`id=eq.${id}`},async()=>{
        try{
          await refreshRoomData();
          if(currentRoom.status==="announced" && currentMode!=="host-room" && currentMode!=="host-gallery" && currentMode!=="gallery" && currentMode!=="closed")await showRoomClosed();
          else if(currentMode==="gallery")renderGallery();
          else if(currentMode==="host-room")hostRoomScreen();
        }catch(e){console.error(e);}
      }).subscribe();
  }

  function drawScreen(){
    currentMode="draw";
    show(`<div class="topline"><div><h1>お絵描きタイム</h1><span class="status">進行中</span></div><div class="help">ルーム：${esc(currentRoom.room_number)}</div></div>
      <p>絵を描いたら「作品を送信」を押してください。</p>
      <div class="canvas-wrap"><canvas id="drawing-canvas" width="900" height="900" aria-label="お絵描きキャンバス"></canvas></div>
      <div class="canvas-buttons"><button class="secondary" id="undo">1つ戻す</button><button class="secondary" id="clear">全消去</button><button id="submit-art">作品を送信</button></div>
      <div class="log-box"><h3>入室ログ</h3><div id="room-log-lines"></div></div>`);
    canvas=$("#drawing-canvas");ctx=canvas.getContext("2d");
    strokes=[];activeStroke=null;redrawCanvas();bindDrawing();renderLogs();
  }
  function canvasPoint(e){
    const rect=canvas.getBoundingClientRect();
    return {x:(e.clientX-rect.left)*canvas.width/rect.width,y:(e.clientY-rect.top)*canvas.height/rect.height};
  }
  function bindDrawing(){
    canvas.addEventListener("pointerdown",e=>{
      e.preventDefault();canvas.setPointerCapture(e.pointerId);
      activeStroke=[canvasPoint(e)];strokes.push(activeStroke);redrawCanvas();
    });
    canvas.addEventListener("pointermove",e=>{
      if(!activeStroke)return;e.preventDefault();activeStroke.push(canvasPoint(e));redrawCanvas();
    });
    const finish=()=>{activeStroke=null;};
    canvas.addEventListener("pointerup",finish);
    canvas.addEventListener("pointercancel",finish);
    $("#undo").onclick=()=>{if(strokes.length){strokes.pop();redrawCanvas();}};
    $("#clear").onclick=async()=>{
      const yes=await modal("描いた絵を全部消しますか？","確認",[
        {label:"キャンセル",value:false,secondary:true},{label:"はい",value:true}
      ]);
      if(yes){strokes=[];redrawCanvas();}
    };
    $("#submit-art").onclick=submitArtwork;
  }
  function redrawCanvas(){
    if(!ctx)return;
    ctx.fillStyle="#fff";ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.strokeStyle="#111";ctx.lineWidth=5;ctx.lineCap="round";ctx.lineJoin="round";
    for(const stroke of strokes){
      if(!stroke.length)continue;
      ctx.beginPath();ctx.moveTo(stroke[0].x,stroke[0].y);
      if(stroke.length===1){ctx.lineTo(stroke[0].x+0.2,stroke[0].y+0.2);}
      else for(let i=1;i<stroke.length;i++)ctx.lineTo(stroke[i].x,stroke[i].y);
      ctx.stroke();
    }
  }
  function renderLogs(){
    const el=$("#room-log-lines");if(!el)return;
    el.innerHTML=roomLogs.length?roomLogs.map(x=>`<div class="log-line">${esc(x.name)}が入室しました。</div>`).join(""):`<div class="help">まだ入室ログはありません</div>`;
  }

  async function submitArtwork(){
    if(busy)return;busy=true;
    try{
      // 送信直前に状態を再確認し、正解発表後の投稿を止める。
      const {data:room,error:roomError}=await db.from("rooms").select("status").eq("id",currentRoom.id).single();
      if(roomError)throw roomError;
      if(room.status==="announced"){busy=false;await showRoomClosed();return;}
      const blob=await new Promise(resolve=>canvas.toBlob(resolve,"image/png"));
      if(!blob)throw new Error("画像を作成できませんでした。");
      loading("作品を保存しています…");
      const path=`${currentRoom.id}/${currentParticipant.id}.png`;
      const {error:uploadError}=await db.storage.from("poyoyon-art").upload(path,blob,{contentType:"image/png",upsert:false});
      if(uploadError)throw uploadError;
      const {data:publicData}=db.storage.from("poyoyon-art").getPublicUrl(path);
      const {data:sub,error}=await db.from("submissions").insert({
        room_id:currentRoom.id,participant_id:currentParticipant.id,name:currentParticipant.name,
        image_path:path,image_url:publicData.publicUrl
      }).select().single();
      if(error){
        // DB登録に失敗した場合は、再送できるよう今回アップロードした画像を片付ける。
        await db.storage.from("poyoyon-art").remove([path]);
        throw error;
      }
      localSubmission=sub;
      const {error:memberError}=await db.from("monthly_members").upsert(
        {month_start:jstMonthStart(),name:currentParticipant.name},
        {onConflict:"month_start,name",ignoreDuplicates:true}
      );
      if(memberError)console.warn("月別メンバー登録に失敗しました",memberError);
      busy=false;answerScreen();
    }catch(e){
      console.error(e);busy=false;
      show(`<h1>作品を保存できませんでした</h1><p>${esc(e.message||"通信エラー")}</p><button id="back-draw">描画画面に戻る</button>`);
      $("#back-draw").onclick=drawScreen;
    }
  }

  function answerScreen(){
    currentMode="answer";
    show(`<h1>回答を入力</h1><p>描いたものの名前を入力してください。</p>
      <div class="field"><label for="answer-input">回答</label><textarea id="answer-input" placeholder="回答を入力"></textarea></div>
      <div class="actions"><button id="answer-send" disabled>送信</button></div>`);
    const input=$("#answer-input"),button=$("#answer-send");
    input.addEventListener("input",()=>button.disabled=!trim(input.value));
    button.onclick=async()=>{
      const answer=trim(input.value);if(!answer)return;
      const yes=await modal("この回答で送信しますか？送信後は回答を変更できません。","確認",[
        {label:"いいえ",value:false,secondary:true},{label:"はい",value:true}
      ]);
      if(!yes)return;
      loading("回答を送信しています…");
      const {data:room,error:roomError}=await db.from("rooms").select("status").eq("id",currentRoom.id).single();
      if(roomError){toast("ルーム状態を確認できませんでした。");answerScreen();return;}
      if(room.status==="announced"){await showRoomClosed();return;}
      const {data,error}=await db.from("submissions").update({answer_text:answer})
        .eq("id",localSubmission.id).is("answer_text",null).select().single();
      if(error){console.error(error);await toast("回答を送信できませんでした。");answerScreen();return;}
      localSubmission=data;await refreshRoomData();completeScreen();
    };
  }
  function completeScreen(){
    currentMode="complete";
    show(`<div class="center"><h1>入力完了！</h1><p>回答ありがとう✨️</p><button id="show-gallery">みんなの作品を見る</button></div>`);
    $("#show-gallery").onclick=galleryScreen;
  }
  async function galleryScreen(){
    await refreshRoomData();renderGallery();
  }
  function cardHtml(s){
    return `<article class="submission-card">
      <img src="${esc(s.image_url)}" alt="イラスト" loading="lazy" onerror="this.outerHTML='<div class=&quot;empty&quot;>画像を読み込めませんでした</div>'">
      <div class="submission-meta"><span>ルーム番号：${esc(currentRoom.room_number)}</span><span>作者：${esc(s.name)}</span></div>
      <div class="answer">${esc(s.answer_text||"")}</div>
    </article>`;
  }
  function renderGallery(){
    currentMode="gallery";
    const published=roomSubmissions.filter(s=>s.answer_text!==null);
    show(`<div class="topline"><div><h1>みんなの作品</h1><span class="status">${currentRoom.status==="announced"?"正解発表済み":"進行中"}</span></div><div class="help">ルーム：${esc(currentRoom.room_number)}</div></div>
      ${currentRoom.status==="announced"?`<div class="notice">正解：<strong>${esc(currentRoom.answer_text||"")}</strong></div>`:""}
      ${published.length?published.map(cardHtml).join(""):`<div class="empty">まだ公開された作品はありません</div>`}
      <div class="actions"><button class="secondary" id="gallery-home">最初に戻る</button></div>`);
    $("#gallery-home").onclick=home;bindImageZoom();
  }
  function bindImageZoom(){
    document.querySelectorAll(".submission-card img").forEach(img=>{
      img.onclick=()=>{
        modalRoot.innerHTML=`<div class="modal-backdrop image-modal"><img src="${esc(img.src)}" alt="拡大イラスト"></div>`;
        modalRoot.querySelector(".modal-backdrop").onclick=()=>modalRoot.innerHTML="";
      };
    });
  }
  async function showRoomClosed(){
    currentMode="closed";
    try{await refreshRoomData();}catch(e){console.error(e);}
    show(`<div class="center"><h1>このルームは終了しました</h1><p>作品一覧を閲覧できます。</p><button id="closed-gallery">みんなの作品を見る</button></div>`);
    $("#closed-gallery").onclick=galleryScreen;
  }

  function collectionGate(){
    currentMode="collection-gate";
    show(`<h1>コレクションを見る</h1><p>閲覧する方のお名前を入力してください。</p>
      <div class="field"><label for="viewer-name">名前</label><input id="viewer-name" placeholder="名前を入力"></div>
      <div class="actions"><button id="collection-enter" disabled>見る</button><button class="secondary" id="collection-back">戻る</button></div>`);
    const input=$("#viewer-name"),button=$("#collection-enter");
    input.oninput=()=>button.disabled=!trim(input.value);
    $("#collection-back").onclick=home;
    button.onclick=()=>{if(trim(input.value))collectionScreen("");};
  }
  async function collectionScreen(searchNumber=""){
    currentMode="collection";loading("コレクションを読み込んでいます…");
    try{
      let query=db.from("submissions")
        .select("id,room_id,name,image_url,answer_text,submitted_at,rooms!inner(room_number,created_at,status,answer_text)")
        .eq("rooms.status","announced").not("answer_text","is",null)
        .order("submitted_at",{ascending:true});
      if(searchNumber)query=query.eq("rooms.room_number",searchNumber);
      const {data,error}=await query;if(error)throw error;
      const items=data||[];
      items.sort((a,b)=>{
        const numberOrder=a.rooms.room_number.localeCompare(b.rooms.room_number);
        if(numberOrder)return numberOrder;
        const generationOrder=new Date(a.rooms.created_at)-new Date(b.rooms.created_at);
        return generationOrder||new Date(a.submitted_at)-new Date(b.submitted_at);
      });
      show(`<div class="topline"><h1>コレクション</h1><button class="secondary small" id="collection-home">戻る</button></div>
        <div class="row"><input id="collection-search" inputmode="numeric" maxlength="8" placeholder="8桁のルーム番号" value="${esc(searchNumber)}"><button id="search-btn">検索</button><button class="secondary" id="clear-search">検索解除</button></div>
        ${items.length?items.map(s=>`<article class="submission-card">
          <img src="${esc(s.image_url)}" alt="イラスト" loading="lazy" onerror="this.outerHTML='<div class=&quot;empty&quot;>画像を読み込めませんでした</div>'">
          <div class="submission-meta"><span>ルーム番号：${esc(s.rooms.room_number)}</span><span>作者：${esc(s.name)}</span></div>
          <div class="answer">${esc(s.answer_text||"")}</div>
        </article>`).join(""):`<div class="empty">${searchNumber?"作品が見つかりません":"準備中"}</div>`}`);
      $("#collection-home").onclick=home;
      $("#collection-search").oninput=e=>{e.target.value=normalizeDigits(e.target.value);};
      $("#search-btn").onclick=()=>{
        const n=normalizeDigits($("#collection-search").value);
        if(!roomPattern.test(n)){toast("8桁のルーム番号を入力してください");return;}
        collectionScreen(n);
      };
      $("#clear-search").onclick=()=>collectionScreen("");
      bindImageZoom();
    }catch(e){
      console.error(e);show(`<h1>読み込みに失敗しました</h1><p>${esc(e.message||"通信エラー")}</p><button id="collection-retry">戻る</button>`);
      $("#collection-retry").onclick=home;
    }
  }

  function hostHome(){
    cleanupRoomChannel();currentRoom=null;currentParticipant=null;localSubmission=null;
    currentMode="host-home";
    show(`<h1>ホスト画面</h1>
      <div class="actions"><button id="host-enter">ルームに入る</button><button class="secondary" id="host-manage">作成したルームの管理</button></div>
      <div class="actions"><button class="secondary" id="host-home-back">最初に戻る</button></div>`);
    $("#host-enter").onclick=hostJoinForm;
    $("#host-manage").onclick=manageRooms;
    $("#host-home-back").onclick=home;
  }
  function hostJoinForm(){
    currentMode="host-join";
    show(`<h1>ホスト：ルームに入る</h1><div class="field"><label for="host-room-number">ルーム番号（8桁）</label><input id="host-room-number" inputmode="numeric" maxlength="8" placeholder="例：26122901"></div>
      <div class="actions"><button id="host-room-go" disabled>入室</button><button class="secondary" id="host-back">戻る</button></div>`);
    const input=$("#host-room-number"),button=$("#host-room-go");
    input.oninput=()=>{input.value=normalizeDigits(input.value);button.disabled=!roomPattern.test(input.value);};
    $("#host-back").onclick=hostHome;
    button.onclick=async()=>{
      try{
        loading("ルームを開いています…");
        currentRoom=await ensureRoom(input.value);
        currentParticipant=null;localSubmission=null;
        await refreshRoomData();subscribeRoom();await hostRoomScreen();
      }catch(e){console.error(e);await toast(e.message||"ルームを開けませんでした");hostHome();}
    };
  }
  async function manageRooms(){
    currentMode="host-manage";loading("ルーム一覧を読み込んでいます…");
    try{
      const {data,error}=await db.from("rooms").select("id,room_number,status,created_at")
        .is("deleted_at",null).order("created_at",{ascending:false});
      if(error)throw error;
      const rows=await Promise.all((data||[]).map(async room=>{
        const [p,s]=await Promise.all([
          db.from("participants").select("id",{count:"exact",head:true}).eq("room_id",room.id),
          db.from("submissions").select("id",{count:"exact",head:true}).eq("room_id",room.id).not("answer_text","is",null)
        ]);
        return {...room,participants:p.count||0,answers:s.count||0};
      }));
      show(`<h1>作成したルームの管理</h1>
        ${rows.length?rows.map(r=>`<div class="room-row"><div><strong>${esc(r.room_number)}</strong><div class="room-info">参加人数：${r.participants}人 ／ 回答人数：${r.answers}人 ・ ${r.status==="announced"?"正解発表済み":"進行中"}</div></div>
          <div class="room-actions"><button class="small" data-open="${r.id}">入室</button><button class="small danger" data-delete="${r.id}">削除</button></div></div>`).join(""):`<div class="empty">作成したルームはありません</div>`}
        <div class="actions"><button class="secondary" id="manage-back">戻る</button></div>`);
      $("#manage-back").onclick=hostHome;
      document.querySelectorAll("[data-open]").forEach(button=>button.onclick=async()=>{
        try{
          const {data,error}=await db.from("rooms").select("*").eq("id",button.dataset.open).single();
          if(error)throw error;
          currentRoom=data;currentParticipant=null;localSubmission=null;
          await refreshRoomData();subscribeRoom();await hostRoomScreen();
        }catch(e){toast(e.message||"ルームを開けませんでした");}
      });
      document.querySelectorAll("[data-delete]").forEach(button=>button.onclick=async()=>{
        const yes=await modal("このルームを管理一覧から削除しますか？作品・回答・アーカイブは残ります。","確認",[
          {label:"キャンセル",value:false,secondary:true},{label:"削除",value:true}
        ]);
        if(!yes)return;
        const {error}=await db.from("rooms").update({deleted_at:new Date().toISOString()}).eq("id",button.dataset.delete);
        if(error)await toast(error.message);else manageRooms();
      });
    }catch(e){console.error(e);await toast(e.message||"一覧を取得できませんでした");hostHome();}
  }
  async function hostRoomScreen(){
    currentMode="host-room";
    await refreshRoomData();
    const {data:people,error}=await db.from("participants").select("id,name").eq("room_id",currentRoom.id);
    if(error)throw error;
    const count=people?.length||0;
    const answered=roomSubmissions.filter(s=>s.answer_text!==null).length;
    show(`<div class="topline"><div><h1>ホスト：ルーム</h1><span class="status">${currentRoom.status==="announced"?"正解発表済み":"進行中"}</span></div><strong>${esc(currentRoom.room_number)}</strong></div>
      <p>回答者／参加人数：${answered}／${count}人</p>
      <div class="field"><label for="correct-answer">正解</label><textarea id="correct-answer" placeholder="正解を入力">${esc(currentRoom.answer_text||"")}</textarea></div>
      <div class="actions"><button id="announce">正解発表・再発表</button><button class="secondary" id="host-room-gallery">回答提出一覧</button></div>
      <div class="actions"><button class="secondary" id="host-room-back">ホスト画面へ戻る</button></div>
      <hr><h2>回答提出一覧</h2>
      ${roomSubmissions.length?roomSubmissions.map(s=>`<div class="room-row"><div><strong>${esc(s.name)}</strong><div class="room-info">${s.answer_text!==null?`回答：${esc(s.answer_text)}`:"回答未送信"}</div></div><span class="status">${s.answer_text!==null?"回答済み":"未回答"}</span></div>`).join(""):`<div class="empty">まだ作品はありません</div>`}`);
    $("#announce").onclick=async()=>{
      const answer=trim($("#correct-answer").value);if(!answer){toast("正解を入力してください");return;}
      const {error}=await db.from("rooms").update({status:"announced",answer_text:answer,announced_at:new Date().toISOString()}).eq("id",currentRoom.id);
      if(error){await toast(error.message);return;}
      await refreshRoomData();hostRoomScreen();
    };
    $("#host-room-gallery").onclick=renderHostSubmissions;
    $("#host-room-back").onclick=hostHome;
  }
  function renderHostSubmissions(){
    currentMode="host-gallery";
    show(`<h1>回答提出一覧</h1>
      ${roomSubmissions.length?roomSubmissions.map(s=>`<article class="submission-card">
        <img src="${esc(s.image_url)}" alt="イラスト" onerror="this.outerHTML='<div class=&quot;empty&quot;>画像を読み込めませんでした</div>'">
        <div class="submission-meta"><span>${esc(s.name)}</span><span>${s.answer_text!==null?"回答済み":"回答未送信"}</span></div>
        <div class="answer">${esc(s.answer_text||"")}</div>
      </article>`).join(""):`<div class="empty">まだ作品はありません</div>`}
      <div class="actions"><button class="secondary" id="host-gallery-back">戻る</button></div>`);
    $("#host-gallery-back").onclick=hostRoomScreen;bindImageZoom();
  }

  async function boot(){
    if(!cfg.SUPABASE_URL||!cfg.SUPABASE_ANON_KEY||cfg.SUPABASE_URL.includes("YOUR-PROJECT")||cfg.SUPABASE_ANON_KEY.includes("YOUR_")){
      show(`<h1>初期設定が必要です</h1><p>README.txtを確認し、config.example.jsをconfig.jsにコピーして、専用SupabaseプロジェクトのURLと公開用キーを設定してください。</p>`);
      return;
    }
    if(!window.supabase?.createClient){show(`<h1>読み込みに失敗しました</h1><p>Supabaseライブラリを読み込めませんでした。通信環境を確認して再読み込みしてください。</p>`);return;}
    db=window.supabase.createClient(cfg.SUPABASE_URL,cfg.SUPABASE_ANON_KEY);
    home();
    // JSTの月替わり後、ホーム画面を開いたままでも一覧を更新。
    setInterval(()=>{if(currentMode==="home")loadMonthlyMembers();},60000);
  }
  boot();
})();

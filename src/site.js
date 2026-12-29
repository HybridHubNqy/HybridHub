/* Hybrid Hub: mobile menu. */
(function(){
  var header=document.querySelector('.header'),toggle=document.querySelector('.menu-toggle');
  if(!header||!toggle)return;
  toggle.addEventListener('click',function(){var open=header.classList.toggle('open');toggle.setAttribute('aria-expanded',open)});
})();
/* Where this visit came from (another website or a ?utm_source= link), kept for this tab only
   so the Apply and drop-in forms can say how the person found us. Never sent unless a form is sent. */
var hhSource=(function(){
  var k='hh-source',saved;
  try{saved=sessionStorage.getItem(k)}catch(e){}
  if(saved!=null)return saved;
  var q=function(n){var m=location.search.match(new RegExp('[?&]'+n+'=([^&]*)'));return m?decodeURIComponent(m[1].replace(/\+/g,' ')):''};
  var parts=[],utm=[q('utm_source'),q('utm_medium'),q('utm_campaign')].filter(Boolean).join(' / ');
  // hybridhubnqy.co.uk/ig, /join and /coach are the links in the Instagram bio (Instagram's app often hides where a visit came from).
  if(!utm&&/^\/(ig|join|coach)(\.html)?\/?$/.test(location.pathname))utm='instagram / bio link';
  if(utm)parts.push(utm);
  var ref='';try{var r=new URL(document.referrer);if(r.hostname&&r.hostname!==location.hostname)ref=r.hostname.replace(/^www\./,'')}catch(e){}
  if(ref)parts.push('from '+ref);
  var v=parts.join(', ')||'Typed the address or a bookmark (no referring website)';
  try{sessionStorage.setItem(k,v)}catch(e){}
  return v;
})();
/* Apply form: sent by email through Web3Forms, using the form key in Pages CMS → Site settings. */
(function(){
  var form=document.querySelector('[data-form]');if(!form)return;
  var msg=form.querySelector('.form-msg'),btn=form.querySelector('button[type=submit]'),done=form.parentNode.querySelector('.form-done'),label=btn.textContent;
  // Preselect a choice from the button that was clicked, e.g. apply.html?plan=2X
  var plan=(location.search.match(/[?&]plan=([^&]+)/)||[])[1];
  if(plan){plan=decodeURIComponent(plan).toLowerCase();var r=[].slice.call(form.querySelectorAll('input[type=radio]')).filter(function(i){return i.value.toLowerCase().indexOf(plan)>-1})[0];if(r)r.checked=true}
  // Questions marked "Show only when" appear once one of those choices is picked (e.g. START's days and times).
  var cond=[].slice.call(form.querySelectorAll('[data-show-when]'));
  function shown(el){var q=el.closest('[data-show-when]');return !q||!q.hidden}
  function update(){
    var picked=[].map.call(form.querySelectorAll('input:checked'),function(i){return i.value.toLowerCase()});
    cond.forEach(function(q){
      var want=q.getAttribute('data-show-when').toLowerCase().split('|');
      q.hidden=!want.some(function(w){return picked.some(function(v){return v.indexOf(w)>-1})});
    });
  }
  update();form.addEventListener('change',update);
  form.addEventListener('input',function(ev){var f=ev.target.closest('.field');if(f)f.classList.remove('invalid')});
  form.addEventListener('change',function(ev){var f=ev.target.closest('.field');if(f)f.classList.remove('invalid')});
  // For the owners' stats: which form, the membership picked, how they heard about us and how they reached the
  // site. Never their name, email, phone or message.
  function logSent(data){
    var url=form.getAttribute('data-log');if(!url||!navigator.sendBeacon)return;
    var heard='',choice='';
    Object.keys(data).forEach(function(k){
      if(/hear about/i.test(k))heard=data[k];
      else if(!choice&&/membership|package|option/i.test(k)&&k!=='access_key'&&k!=='subject')choice=data[k];
    });
    try{navigator.sendBeacon(url,new Blob([JSON.stringify({form:location.pathname,choice:choice==='-'?'':choice,heard:heard==='-'?'':heard,source:hhSource})],{type:'text/plain'}))}catch(e){}
  }
  function nameOf(field){var l=field.querySelector('legend,span');return l?l.childNodes[0].textContent.trim():'this'}
  form.addEventListener('submit',function(ev){
    ev.preventDefault();msg.textContent='';
    var bad=[];
    form.querySelectorAll('.field').forEach(function(field){
      if(!shown(field))return;
      var ok=true;
      if(field.hasAttribute('data-group')){if(field.hasAttribute('data-required'))ok=!!field.querySelector('input:checked')}
      else{var i=field.querySelector('input,textarea,select'),v=i.value.trim();
        if(i.required&&!v)ok=false;
        else if(v&&i.type==='email'&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))ok=false}
      field.classList.toggle('invalid',!ok);if(!ok)bad.push(field);
    });
    if(bad.length){msg.textContent='Please check: '+bad.map(nameOf).join(', ')+'.';var f=bad[0].querySelector('input,textarea,select');if(f)f.focus();return}
    if(form.elements.botcheck.checked)return;
    var key=form.getAttribute('data-key');
    if(!key){msg.textContent='Sorry, this form can’t send from the website yet. Please try again soon.';return}
    // Name the page in the subject and at the top of the email, so the owners can always tell which form it was.
    var page=document.title.split(' · ')[0].trim(),subject=form.getAttribute('data-subject')||'New message from the website';
    if(page&&subject.toLowerCase().indexOf(page.toLowerCase())<0)subject+=' ('+page+' page)';
    var data={access_key:key,subject:subject,from_name:'Hybrid Hub website','Form':(page||'Website')+' page, '+location.host+location.pathname};
    form.querySelectorAll('.field').forEach(function(field){
      if(!shown(field))return;
      var title=nameOf(field),value;
      if(field.hasAttribute('data-group'))value=[].map.call(field.querySelectorAll('input:checked'),function(i){return i.value}).join(', ');
      else{var i=field.querySelector('input,textarea,select');value=i.value.trim();if(i.type==='email'&&value)data.replyto=value}
      data[title]=value||'-';
    });
    data['Came to the website']=hhSource;
    btn.disabled=true;btn.textContent='Sending…';
    fetch('https://api.web3forms.com/submit',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify(data)})
      .then(function(r){return r.json()})
      .then(function(j){if(!j.success)throw new Error();logSent(data);form.hidden=true;done.hidden=false;var h=form.parentNode.querySelector('.form-head');if(h)h.hidden=true;done.scrollIntoView({block:'center',behavior:'smooth'})})
      .catch(function(){msg.textContent='Sorry, that didn’t send. Please check your connection and try again.'})
      .then(function(){btn.disabled=false;btn.textContent=label});
  });
})();
/* Timetable day tabs. Without JavaScript every day is listed in turn. */
(function(){
  var tt=document.querySelector('[data-timetable]');if(!tt)return;
  var tabs=[].slice.call(tt.querySelectorAll('.tt-day')),lists=[].slice.call(tt.querySelectorAll('.tt-list'));
  tt.classList.add('js-tt');
  function show(key){
    tabs.forEach(function(t){t.setAttribute('aria-selected',t.getAttribute('data-day')===key)});
    lists.forEach(function(l){l.classList.toggle('on',l.getAttribute('data-day')===key)});
  }
  tabs.forEach(function(t){t.addEventListener('click',function(){show(t.getAttribute('data-day'))})});
  // Start on the first day that still has classes (late evening, today may be finished).
  var first=lists.filter(function(l){return l.querySelector('.tt-row')})[0]||lists[0];
  if(first)show(first.getAttribute('data-day'));
  // Day / Week switch. The visitor's choice is remembered on their device.
  var views=tt.querySelector('.tt-views'),dayview=tt.querySelector('.tt-dayview'),week=tt.querySelector('.tt-week');
  if(!views||!week)return;
  var btns=[].slice.call(views.querySelectorAll('button'));
  function view(v){
    btns.forEach(function(b){b.setAttribute('aria-pressed',b.getAttribute('data-view')===v)});
    dayview.hidden=v==='week';week.hidden=v!=='week';
  }
  btns.forEach(function(b){b.addEventListener('click',function(){var v=b.getAttribute('data-view');view(v);try{localStorage.setItem('tt-view',v)}catch(e){}})});
  var saved=null;try{saved=localStorage.getItem('tt-view')}catch(e){}
  var def=tt.getAttribute('data-default-view')==='day'?'day':'week';
  views.hidden=false;
  view(saved==='day'||saved==='week'?saved:(window.matchMedia('(max-width:600px)').matches?'day':def));
})();

// Swipeable option cards on phones: fill the dot of the card in view.
[].forEach.call(document.querySelectorAll('.plans-3'),function(row){
  var dots=row.parentNode.querySelectorAll('.swipe-dots span');if(!dots.length)return;
  function update(){var cards=row.children,best=0,bestD=1e9;for(var i=0;i<cards.length;i++){var d=Math.abs(cards[i].offsetLeft-row.offsetLeft-row.scrollLeft);if(d<bestD){bestD=d;best=i}}
    for(var j=0;j<dots.length;j++)dots[j].className=j===best?'on':''}
  row.addEventListener('scroll',update,{passive:true});update();
});

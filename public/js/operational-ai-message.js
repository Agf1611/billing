// Small DOM-only formatter. Provider text never becomes HTML or executable URLs.
(()=>{'use strict';
 const element=(name,text)=>{const n=document.createElement(name);if(text!==undefined)n.textContent=text;return n;};
 function inline(target,text){const pattern=/(\*\*([^*\n]+)\*\*|`([^`\n]+)`)/g;let start=0;for(const match of text.matchAll(pattern)){target.append(document.createTextNode(text.slice(start,match.index)));target.append(element(match[2]?'strong':'code',match[2]||match[3]));start=match.index+match[0].length;}target.append(document.createTextNode(text.slice(start)));}
 const cells=line=>line.trim().replace(/^\|/,'').replace(/\|$/,'').split('|').map(x=>x.trim());
 function render(target,value){target.replaceChildren();target.classList.add('oc-formatted');const lines=String(value||'').slice(0,12000).replace(/\r\n?/g,'\n').split('\n');let i=0;
 while(i<lines.length){let line=lines[i];if(!line.trim()){i++;continue;}if(/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)){i++;continue;}if(/^\s*>/.test(line)){const quote=element('blockquote');while(i<lines.length&&/^\s*>/.test(lines[i])){const text=lines[i++].replace(/^\s*>\s?/,'');if(text.trim()){const p=element('p');inline(p,text);quote.append(p);}}target.append(quote);continue;}
  if(/^\s*```/.test(line)){i++;const block=[];while(i<lines.length&&!/^\s*```/.test(lines[i]))block.push(lines[i++]);i++;const pre=element('pre');pre.append(element('code',block.join('\n')));target.append(pre);continue;}
  if(line.includes('|')&&i+1<lines.length&&/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i+1])){const header=cells(line),wrap=element('div'),table=element('table'),head=element('thead'),tr=element('tr'),body=element('tbody');wrap.className='oc-message-table';wrap.tabIndex=0;wrap.setAttribute('role','region');wrap.setAttribute('aria-label','Tabel jawaban, geser untuk kolom lainnya');for(const text of header){const th=element('th');th.scope='col';inline(th,text);tr.append(th);}head.append(tr);table.append(head,body);i+=2;while(i<lines.length&&lines[i].includes('|')&&lines[i].trim()){const row=element('tr');for(const text of cells(lines[i++])){const td=element('td');inline(td,text);row.append(td);}body.append(row);}wrap.append(table);target.append(wrap);continue;}
  const heading=line.match(/^\s*#{1,6}\s+(.+)$/);if(heading){const h=element('h3');inline(h,heading[1]);target.append(h);i++;continue;}
  if(/^\s*([-*+]\s+|\d+[.)]\s+)/.test(line)){const ordered=/^\s*\d+[.)]/.test(line),list=element(ordered?'ol':'ul');while(i<lines.length){const item=lines[i].match(ordered?/^\s*\d+[.)]\s+(.+)$/:/^\s*[-*+]\s+(.+)$/);if(!item)break;const li=element('li');inline(li,item[1]);list.append(li);i++;}target.append(list);continue;}
  const paragraph=element('p');inline(paragraph,line);i++;while(i<lines.length&&lines[i].trim()&&!/^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|```)/.test(lines[i])&&!(lines[i].includes('|')&&/---/.test(lines[i+1]||''))){paragraph.append(element('br'));inline(paragraph,lines[i++]);}target.append(paragraph);
 }
 }
 window.OperationalAiMessage={render};
})();

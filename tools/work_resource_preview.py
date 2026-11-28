"""Dedicated opaque-origin HTML resource preview; never serves arbitrary paths."""
import base64
import html
from html.parser import HTMLParser
import json
import mimetypes
import re
from urllib.parse import urljoin,urlsplit,unquote
import work_materials_v40 as materials
import work_resource_packages as packages
import work_notebook as nb

POLICY="sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data:; font-src data:; media-src data:; connect-src data:; form-action 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; frame-ancestors 'self'"
STATIC_POLICY="sandbox; default-src 'none'; style-src 'unsafe-inline' data:; img-src data:; font-src data:; media-src data:; form-action 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; frame-ancestors 'self'"

def _uri(member):
    mime=mimetypes.guess_type(member['path'])[0] or 'application/octet-stream'
    if member['path'].endswith('.js'):mime='text/javascript'
    data=member['content'] if member['encoding']=='base64' else base64.b64encode(member['content'].encode()).decode()
    return 'data:'+mime+';base64,'+data

class Render(HTMLParser):
    def __init__(self,manifest):
        super().__init__(convert_charrefs=False)
        self.files={m['path']:m for m in manifest['files']}
        self.entry=manifest['entry'];self.out=[];self.style=False
        self.skip=set(('base','iframe','frame','object','embed'))
    def resolve(self,url,origin=None):
        try:
            u=urlsplit(urljoin('https://resource.invalid/'+(origin or self.entry),url))
            if u.scheme!='https' or u.netloc!='resource.invalid' or u.query or u.fragment:return None
            return self.files.get(unquote(u.path[1:]))
        except ValueError:return None
    def css(self,text,origin=None):
        def replace(m):
            member=self.resolve(m.group(2).strip(),origin)
            return 'url("'+(_uri(member) if member and member['encoding']=='base64' else 'data:,')+'")'
        return re.sub(r'@import\s+[^;]+;','',re.sub(r'url\(\s*([\'"]?)([^)\'"]+)\1\s*\)',replace,text,flags=re.I),flags=re.I)
    def handle_starttag(self,tag,attrs):
        a=dict(attrs)
        if tag in self.skip or tag=='meta' and 'http-equiv' in a:return
        if tag=='link':
            m=self.resolve(a.get('href') or '')
            if m and m['path'].endswith('.css') and m['encoding']=='utf8':
                # Escape closing style tokens before embedding untrusted CSS.
                css=re.sub(r'</style',lambda _:r'<\/style',self.css(m['content'],m['path']),flags=re.I)
                self.out.append('<style>'+css+'</style>')
            return
        if tag=='style':self.style=True
        safe=[]
        for k,value in attrs:
            if value is None:safe.append(k);continue
            if k in ('srcset','ping','action','formaction','srcdoc','target'):continue
            if k in ('src','href','poster','xlink:href'):
                if tag=='a':
                    if not value.startswith('#'):continue
                elif value.startswith('data:') and tag!='script':pass
                else:
                    member=self.resolve(value)
                    if not member or tag=='script' and not member['path'].endswith('.js'):continue
                    value=_uri(member)
            if k=='style':value=self.css(value)
            safe.append(k+'="'+html.escape(value,quote=True)+'"')
        self.out.append('<'+tag+(' '+' '.join(safe) if safe else '')+'>')
    def handle_startendtag(self,tag,attrs):self.handle_starttag(tag,attrs)
    def handle_endtag(self,tag):
        if tag=='style':self.style=False
        if tag not in self.skip and tag!='link':self.out.append('</'+tag+'>')
    def handle_data(self,data):self.out.append(self.css(data) if self.style else data)
    def handle_entityref(self,name):self.out.append('&'+name+';')
    def handle_charref(self,name):self.out.append('&#'+name+';')
    def handle_decl(self,decl):pass

def render_package(manifest):
    p=Render(manifest)
    entry=p.files[p.entry]
    p.feed(entry['content']);p.close()
    data={name:_uri(m) for name,m in p.files.items() if name!=p.entry}
    def js(value):return json.dumps(value,ensure_ascii=True).replace('<','\\u003c')
    loader='window.KBW_RESOURCE_ASSETS='+js(data)+';const kbwFetch=window.fetch.bind(window);window.fetch=(input,init)=>{if(typeof input==="string"){try{const u=new URL(input,"https://resource.invalid/"+'+js(p.entry)+');const k=decodeURIComponent(u.pathname.slice(1));if(u.origin==="https://resource.invalid"&&!u.search&&!u.hash&&Object.prototype.hasOwnProperty.call(window.KBW_RESOURCE_ASSETS,k))return kbwFetch(window.KBW_RESOURCE_ASSETS[k],init);}catch{}}return Promise.reject(new Error("Only declared package assets are available"));};'
    return '<!DOCTYPE html><meta charset="utf-8"><script>'+loader+'</script>'+''.join(p.out)

def preview(params,path=None):
    if params.get('kind')=='package':
        data=packages.view(params,path)
        manifest=data['manifest']
        if params.get('draftRevision'):
            draft=data['draft']
            if not draft or str(draft['revision'])!=str(params['draftRevision']):nb._err('Package draft changed','revision_conflict',409)
            manifest=draft['manifest']
        if not manifest:nb._err('Package not registered','resource_missing',404)
        return render_package(manifest).encode()
    if params.get('kind')=='html':
        data=materials.detail(params,path)
        source=data['source']
        if params.get('draftRevision'):
            draft=data['draft']
            if not draft or str(draft['revision'])!=str(params['draftRevision']):nb._err('HTML draft changed','revision_conflict',409)
            source=draft['source']
        if data['sourceStatus']!='available':nb._err('Use original Reader for large HTML','resource_source_limit')
        return render_package({'entry':'index.html','files':[{'path':'index.html','encoding':'utf8','content':source}]}).encode()
    nb._err('Unknown preview kind')

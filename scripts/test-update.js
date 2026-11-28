if(process.platform==='win32'){console.log('SKIP updater fixture: memerlukan Linux/Bash.');process.exit(0);}
const fs=require('fs'),os=require('os'),path=require('path'),assert=require('assert/strict'),cp=require('child_process');
const t=fs.mkdtempSync(path.join(os.tmpdir(),'billing-update-check-')),origin=path.join(t,'origin.git'),pub=path.join(t,'publisher'),app=path.join(t,'app'),bin=path.join(t,'bin'),log=path.join(t,'pm2.log');
function run(cmd,args,cwd,env){return cp.execFileSync(cmd,args,{cwd,env:env||process.env,encoding:'utf8',stdio:['ignore','pipe','pipe']});}
function git(args,cwd){return run('git',args,cwd);}
function identity(dir){git(['config','user.name','Fixture'],dir);git(['config','user.email','fixture@example.invalid'],dir);}
try{
 fs.mkdirSync(pub);git(['init','--bare',origin],t);git(['init','-b','main'],pub);identity(pub);
 fs.writeFileSync(path.join(pub,'.gitignore'),'settings.local.json\ndatabase/\nbackups/\n.env\n');fs.writeFileSync(path.join(pub,'app.js'),'version-one');
 fs.copyFileSync(path.resolve(__dirname,'../update.sh'),path.join(pub,'update.sh'));git(['add','--all'],pub);git(['commit','-m','fixture base'],pub);git(['remote','add','origin',origin],pub);git(['push','-u','origin','main'],pub);
 git(['clone','-b','main',origin,app],t);identity(app);fs.mkdirSync(path.join(app,'database'));fs.writeFileSync(path.join(app,'database','billing.db'),'fixture-preserve');fs.writeFileSync(path.join(app,'settings.local.json'),'fixture-config');
 fs.mkdirSync(bin);for(const cmd of ['npm','curl']){fs.writeFileSync(path.join(bin,cmd),'#!/bin/sh\nexit 0\n',{mode:0o700});}
 fs.writeFileSync(path.join(bin,'pm2'),'#!/bin/sh\nprintf "%s\\n" "$*" >> "$PM2_LOG"\nexit 0\n',{mode:0o700});
 // The config is never read by the fake npm; the updater reads server_port using real Node.
 fs.writeFileSync(path.join(app,'settings.local.json'),JSON.stringify({server_port:3001,fixture:true}));const config=fs.readFileSync(path.join(app,'settings.local.json'),'utf8');
 fs.writeFileSync(path.join(pub,'app.js'),'version-two');git(['add','app.js'],pub);git(['commit','-m','fixture next'],pub);git(['push'],pub);
 const env={...process.env,PATH:bin+path.delimiter+process.env.PATH,PM2_LOG:log};
 const output=run('bash',['update.sh'],app,env);assert.match(output,/Update dan health check berhasil/);assert.equal(fs.readFileSync(path.join(app,'app.js'),'utf8'),'version-two');assert.equal(fs.readFileSync(path.join(app,'database','billing.db'),'utf8'),'fixture-preserve');assert.equal(fs.readFileSync(path.join(app,'settings.local.json'),'utf8'),config);
 const b=fs.readdirSync(path.join(app,'backups'))[0],archive=path.join(app,'backups',b,'runtime.tar.gz');assert.equal(fs.statSync(archive).mode&0o777,0o600);assert.match(run('tar',['-tzf',archive],app),/database\/billing.db/);
 const beforeLog=fs.readFileSync(log,'utf8');fs.writeFileSync(path.join(pub,'settings.local.json'),'fixture-remote-overwrite');git(['add','-f','settings.local.json'],pub);git(['commit','-m','fixture forbidden runtime'],pub);git(['push'],pub);
 assert.throws(()=>run('bash',['update.sh'],app,env));assert.equal(fs.readFileSync(path.join(app,'settings.local.json'),'utf8'),config);assert.equal(fs.readFileSync(log,'utf8'),beforeLog,'Forbidden update must stop before touching PM2');
 fs.writeFileSync(path.join(app,'app.js'),'local-edit');assert.throws(()=>run('bash',['update.sh'],app,env));assert.equal(fs.readFileSync(path.join(app,'app.js'),'utf8'),'local-edit');
 console.log('PASS updater fixture: fast-forward, private backup 0600, runtime preserved, forbidden remote and dirty source rejected. PM2/npm/HTTP mocked.');
}finally{fs.rmSync(t,{recursive:true,force:true});}

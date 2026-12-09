import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect,test } from '@playwright/test';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { signInToTestWorkspace, workspaceForTestEmail } from '../support/e2e-auth.js';

// The login layout is measured with single sign-on offered (v1 readiness A3: only for a workspace with an enabled
// identity provider), so the "or" divider and the SSO button are on the page and their spacing is checked.
config({path:'.env'});
const layoutWorkspace='login-layout-sso';
async function workspaceWithSso(){
 const value=process.env.DATABASE_URL_MIGRATE;if(!value)throw new Error('DATABASE_URL_MIGRATE is required for E2E setup');const url=new URL(value);url.pathname=`/${process.env.SI_TEST_DATABASE??'si_test'}`;
 const setup=new Pool({connectionString:url.toString()});
 try{await withTenant(setup,layoutWorkspace,async db=>{await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1) ON CONFLICT(tenant_id) DO NOTHING',[layoutWorkspace]);
  await db.query("INSERT INTO core.oidc_providers(tenant_id,issuer,client_id,client_secret_ref,enabled) VALUES($1,'https://issuer.synthetic.invalid/','layout-client','OIDC_TEST_CLIENT_SECRET',true) ON CONFLICT(tenant_id) DO UPDATE SET enabled=true",[layoutWorkspace]);});}
 finally{await setup.end();}
}

async function signIn(page:import('@playwright/test').Page,email:string){
 await signInToTestWorkspace(page,email);
}

test('phase0_login_without_a_tenant_link_uses_the_workspace_field',async({page,browser})=>{
 // Item 7: a plain /login works; the workspace is typed in (or remembered), so ?tenant= is not needed.
 await page.goto('/login');await page.evaluate(()=>localStorage.removeItem('si-login-tenant'));await page.reload();
 const workspace=page.getByLabel('Workspace');
 await expect(workspace).toHaveValue('');
 await page.getByLabel('Email').fill('phase0-login@synthetic.example');await page.getByLabel('Password').fill('golden-local-only');
 await page.getByRole('button',{name:'Sign in',exact:true}).click();
 await expect(page).toHaveURL(/\/login/); // the empty workspace field stops the form
 await workspace.fill(workspaceForTestEmail('phase0-login@synthetic.example'));
 await page.getByRole('button',{name:'Sign in',exact:true}).click();
 await expect(page).toHaveURL('/');
 // The next visit to /login remembers the workspace.
 await page.context().clearCookies();await page.goto('/login');
 await expect(page.getByLabel('Workspace')).toHaveValue(workspaceForTestEmail('phase0-login@synthetic.example'));
 // The Powered by pill carries the official logo with its wordmark (600x120), not the 71x96 mark-only cut-out.
 const poweredBy=page.getByRole('img',{name:'ScaleHealthTech'});
 await expect.poll(()=>poweredBy.evaluate(image=>(image as HTMLImageElement).naturalWidth)).toBeGreaterThanOrEqual(600);
 expect(await poweredBy.evaluate(image=>{const {width,height}=image.getBoundingClientRect();return width/height;})).toBeGreaterThan(4);
 // The UI report pair (CLAUDE.md 12): the app's login beside the prototype's, both at 1440x900.
 mkdirSync('docs/acceptance/phase0/prototype',{recursive:true});
 await page.setViewportSize({width:1440,height:900});await page.screenshot({path:'docs/acceptance/phase0/login.png'});
 const prototype=await browser.newPage({viewport:{width:1440,height:900}});
 try{await prototype.goto(pathToFileURL(resolve('docs/prototype/index.html')).href);await expect(prototype.getByRole('button',{name:'Sign in',exact:true})).toBeVisible();await prototype.screenshot({path:'docs/acceptance/phase0/prototype/login.png'});}
 finally{await prototype.close();}
});

test('login_page_makes_no_external_requests_and_stops_all_motion_under_reduced_motion',async({browser})=>{
 // Decision 90: the redesigned login is frontend only; it requests nothing outside the app, and under
 // prefers-reduced-motion nothing animates (the finished state is shown).
 for(const reducedMotion of ['no-preference','reduce'] as const){
  const context=await browser.newContext({viewport:{width:1440,height:900},reducedMotion});const page=await context.newPage();
  const external:string[]=[];page.on('request',request=>{const url=new URL(request.url());if(!['127.0.0.1','localhost'].includes(url.hostname)&&url.protocol!=='data:')external.push(url.href);});
  try{
   await page.goto('/login');await expect(page.getByRole('heading',{name:'Sign in'})).toBeVisible();
   await expect(page.getByRole('heading',{name:'Scale Insyght'})).toBeVisible();
   await expect(page.getByText('Connect your sources. Agents profile them, map how data flows between them, and answer questions with the evidence.',{exact:true})).toBeVisible();
   await expect(page.getByRole('button',{name:'Sign in',exact:true})).toBeVisible();
   await expect(page.getByText('New here? Access is by invitation from your workspace admin.',{exact:true})).toBeVisible();
   // The orbit is decorative: hidden from assistive technology.
   await expect(page.locator('.login-orbit')).toHaveAttribute('aria-hidden','true');
   const running=await page.evaluate(()=>document.getAnimations().filter(animation=>animation.playState==='running').length);
   if(reducedMotion==='reduce')expect(running).toBe(0);else expect(running).toBeGreaterThan(0);
   if(reducedMotion==='no-preference')await page.screenshot({path:'docs/acceptance/login/login.png'});
   expect(external).toEqual([]);
  }finally{await context.close();}
 }
});

test('login_layout_fills_the_screen_and_keeps_each_column_clear_at_1280_1440_1920_and_2560',async({browser})=>{
 // Fill-the-screen polish (8 Dec 2026, replacing the fixed 1440px container of the 7 Dec spacing pass): the content is
 // about 90% of the window (at most 1760px) and centred both ways, the card is 360 to 440px, headline and orbit grow
 // with the window, the five steps stay on one row, the legend uses the evidence colours and the hub's text is at least
 // 11px as drawn. The illustration's cards and chips stay inside its column and off the orbit.
 await workspaceWithSso();
 const sizes:Record<number,{fit:number;wordmark:number}>={};
 for(const [width,height] of [[1280,800],[1440,900],[1920,1080],[2560,1440]] as const){
  const context=await browser.newContext({viewport:{width,height},reducedMotion:'reduce'});const page=await context.newPage();
  try{
   await page.goto(`/login?tenant=${layoutWorkspace}`);await expect(page.getByRole('heading',{name:'Sign in'})).toBeVisible();
   await expect(page.getByRole('button',{name:'Continue with single sign-on'})).toBeVisible();
   const box=async(selector:string)=>(await page.locator(selector).first().boundingBox())!;
   const [intro,orbit,side,form,fit,powered]=[await box('.login-intro'),await box('.login-orbit'),await box('.login-side'),await box('.login-side form'),await box('.orbit-fit'),await box('.login-side .ui-powered-by, .login-side .powered-by')];
   // Width: about 90% of the window, at most 1760px, centred; columns in order with a gap; the card 360 to 440px.
   const content=Math.min(width*.9,1760);const left=(width-content)/2;
   expect(Math.abs(intro.x-left),`left edge at ${width}`).toBeLessThanOrEqual(2);expect(Math.abs(side.x+side.width-(width-left)),`right edge at ${width}`).toBeLessThanOrEqual(2);
   expect(orbit.x-(intro.x+intro.width)).toBeGreaterThanOrEqual(35);expect(side.x-(orbit.x+orbit.width)).toBeGreaterThanOrEqual(35);
   expect(side.width).toBeGreaterThanOrEqual(359);expect(side.width).toBeLessThanOrEqual(441);
   // Height: centred, the two empty bands equal and neither more than a fifth of the window.
   const top=Math.min(intro.y,orbit.y,side.y);const bottom=Math.max(intro.y+intro.height,orbit.y+orbit.height,side.y+side.height);
   expect(top).toBeGreaterThanOrEqual(23);expect(Math.abs(top-(height-bottom))).toBeLessThanOrEqual(4);expect(top,`empty band at ${width}x${height}`).toBeLessThanOrEqual(height*.2);
   sizes[width]={fit:fit.width,wordmark:await page.locator('.login-wordmark').evaluate(element=>parseFloat(getComputedStyle(element).fontSize))};
   // The orbit fits its column; cards, chips and legend are inside the column 16px from its edges and never over the orbit.
   expect(fit.x).toBeGreaterThanOrEqual(orbit.x+15);expect(fit.x+fit.width).toBeLessThanOrEqual(orbit.x+orbit.width-15);
   for(const selector of ['.orbit-card--nightly','.orbit-card--answer','.orbit-chip--profiler','.orbit-chip--analytic','.orbit-legend']){
    const item=await box(selector);
    expect(item.x,selector).toBeGreaterThanOrEqual(orbit.x+15);expect(item.x+item.width,selector).toBeLessThanOrEqual(orbit.x+orbit.width-15);
    expect(item.y+item.height<=fit.y+1||item.y>=fit.y+fit.height-1,selector).toBe(true);
   }
   // The five steps are one row inside the column; no step chip or pill wraps.
   const steps=await page.locator('.login-steps li').all();expect(steps).toHaveLength(5);
   expect(new Set(await Promise.all(steps.map(async step=>Math.round((await step.boundingBox())!.y)))).size,`steps on one row at ${width}px`).toBe(1);
   const row=await box('.login-steps');expect(row.x+row.width,`steps inside the column at ${width}px`).toBeLessThanOrEqual(intro.x+intro.width+1);
   // Lines are counted on the label's text only: an icon centred beside it has its own top, which is not a second line.
   for(const item of await page.locator('.login-pills li, .login-steps li').all()){
    const lines=await item.evaluate(element=>{const tops=new Set<number>();for(const node of element.childNodes){if(node.nodeType!==Node.TEXT_NODE||!node.textContent?.trim())continue;const range=document.createRange();range.selectNodeContents(node);for(const rect of range.getClientRects())tops.add(Math.round(rect.top));}return tops.size;});
    expect(lines,`${await item.innerText()} at ${width}px`).toBe(1);
    const item_=(await item.boundingBox())!;expect(item_.x+item_.width,`${await item.innerText()} inside the column at ${width}px`).toBeLessThanOrEqual(intro.x+intro.width+1);}
   // Legend lines are drawn like the orbit's: declared solid green, parsed solid blue, inferred dashed amber.
   const drawn=await page.evaluate(()=>{const css=(selector:string)=>getComputedStyle(document.querySelector(selector)!);
    return (['declared','parsed','inferred'] as const).map(kind=>({kind,legend:css(`.orbit-legend .legend-${kind}`).borderTopColor,style:css(`.orbit-legend .legend-${kind}`).borderTopStyle,line:css(`.orbit-line--${kind}`).stroke,dashed:css(`.orbit-line--${kind}`).strokeDasharray!=='none'}));});
   expect(drawn.map(item=>[item.kind,item.legend,item.style])).toEqual([['declared','rgb(21, 128, 61)','solid'],['parsed','rgb(37, 99, 235)','solid'],['inferred','rgb(217, 119, 6)','dashed']]);
   for(const item of drawn){expect(item.legend,item.kind).toBe(item.line);expect(item.dashed,item.kind).toBe(item.kind==='inferred');}
   // The hub's text is at least 11px as drawn (the stage is scaled to its column) and each line is one line.
   for(const text of await page.locator('.orbit-hub strong, .orbit-hub small').all()){
    const drawnSize=await text.evaluate(element=>parseFloat(getComputedStyle(element).fontSize)*element.getBoundingClientRect().height/(element as HTMLElement).offsetHeight);
    expect(drawnSize,`hub text at ${width}px`).toBeGreaterThanOrEqual(11);
    expect(await text.evaluate(element=>{const range=document.createRange();range.selectNodeContents(element);return new Set([...range.getClientRects()].map(rect=>Math.round(rect.top))).size;})).toBe(1);
   }
   // Sign-in card: 32px padding, 24px above "or", Powered by 24px below the card.
   expect(await page.locator('.login-side form').evaluate(element=>getComputedStyle(element).padding)).toBe('32px');
   const divider=await box('.login-divider');const signIn=await box('.login-side form button[type="submit"]');
   expect(Math.round(divider.y-(signIn.y+signIn.height))).toBe(24);
   expect(Math.round(powered.y-(form.y+form.height))).toBe(24);
   await page.screenshot({path:`docs/acceptance/login/login-${width}.png`});
  }finally{await context.close();}
 }
 // A larger screen shows a larger orbit and headline, not more empty space.
 expect(sizes[1920]!.fit).toBeGreaterThanOrEqual(sizes[1440]!.fit*1.25);expect(sizes[1920]!.wordmark).toBeGreaterThan(sizes[1440]!.wordmark*1.2);
});

test('login_drops_the_illustration_below_1100px_and_stacks_below_760px',async({browser})=>{
 for(const [width,height,layout] of [[1099,800,'side by side'],[800,800,'side by side'],[759,900,'stacked']] as const){
  const context=await browser.newContext({viewport:{width,height},reducedMotion:'reduce'});const page=await context.newPage();
  try{
   await page.goto('/login');await expect(page.getByRole('heading',{name:'Sign in'})).toBeVisible();
   await expect(page.locator('.login-orbit')).toBeHidden();
   const intro=(await page.locator('.login-intro').boundingBox())!;const side=(await page.locator('.login-side').boundingBox())!;
   if(layout==='side by side'){expect(intro.x+intro.width,`${width}px`).toBeLessThan(side.x);expect(intro.y<side.y+side.height&&side.y<intro.y+intro.height,`${width}px`).toBe(true);}
   else expect(side.y,`${width}px`).toBeGreaterThanOrEqual(intro.y+intro.height);
   expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),`no sideways scroll at ${width}px`).toBe(true);
  }finally{await context.close();}
 }
});

test('phase0_golden_login_reaches_empty_home_and_tenant_usage',async({page})=>{
 // Decision 67 follow-up: the app serves its own fonts and calls no third-party font host.
 const fontHosts:string[]=[];page.on('request',request=>{const host=new URL(request.url()).hostname;if(/fonts\.(googleapis|gstatic)\.com$/.test(host))fontHosts.push(host);});
 await page.goto(`/login?tenant=${encodeURIComponent(workspaceForTestEmail('phase0-login@synthetic.example'))}`);
 await expect(page.getByRole('heading',{name:'Sign in'})).toBeVisible();
 await signInToTestWorkspace(page,'phase0-login@synthetic.example');
 await expect(page).toHaveURL('/');
 await expect(page.getByText('Analytic mode · read-only')).toBeVisible();
 await expect(page.getByRole('heading',{name:'Good afternoon'})).toBeVisible();
 await expect(page.getByRole('heading',{name:'Connect a source to get started'})).toBeVisible();
 const workspace=page.getByRole('button',{name:/Workspace/});
 await expect(workspace).toHaveAttribute('aria-expanded','true');
 await workspace.click();await expect(workspace).toHaveAttribute('aria-expanded','false');
 await page.reload();
 await expect(page.getByRole('button',{name:/Workspace/})).toHaveAttribute('aria-expanded','false');
 await page.getByRole('button',{name:/Workspace/}).click();
 await page.getByRole('button',{name:'Account'}).click();
 await page.getByRole('menuitem',{name:'Usage'}).click();
 await expect(page.getByRole('heading',{name:'Usage',exact:true})).toBeVisible();
 await expect(page.getByText('Active users')).toBeVisible();
 // Daily model budget: USD caps per workspace and per person (decision 43).
 for(const label of ['Workspace spend today · daily cap','Your spend today · daily cap per person'])await expect(page.locator('.usage-model .usage-summary > div').filter({hasText:label}).locator('strong')).toHaveText(/^USD \d+\.\d{2} of \d+\.\d{2}$/);
 await expect(page.getByRole('menuitem',{name:'Sign out'})).toBeVisible();
 expect(fontHosts).toEqual([]);
 await expect.poll(()=>page.evaluate(()=>document.fonts.check('16px Inter'))).toBe(true);
});

test('phase1_connector_add_starts_with_empty_state_and_real_postgres_credentials',async({page})=>{
 await signIn(page,'phase1-profile@synthetic.example');
 await expect(page).toHaveURL('/');
 await page.getByRole('link',{name:/Connectors/}).click();
 await expect(page.getByText(/No sources connected/)).toBeVisible();
 await page.locator('.page-heading').getByRole('button',{name:/Add connector/}).click();
 await expect(page.getByRole('heading',{name:'Add a PostgreSQL source'})).toBeVisible();
 await expect(page.getByLabel('Host')).toBeVisible();
 await expect(page.getByLabel('Database')).toBeVisible();
 await expect(page.getByLabel('Test source')).toHaveCount(0);
});

test('phase1_connector_add_offers_snowflake_with_key_pair_or_password',async({page})=>{
 // Decision 73: the form only. No Snowflake account is reached; a malformed credential is refused before it is stored.
 await signIn(page,'phase1-profile@synthetic.example');
 await page.getByRole('link',{name:/Connectors/}).click();
 await page.locator('.page-heading').getByRole('button',{name:/Add connector/}).click();
 await page.getByLabel('Source type').selectOption('snowflake');
 await expect(page.getByRole('heading',{name:'Add a Snowflake source'})).toBeVisible();
 for(const label of ['Account','Warehouse','Database','Role (optional)','Username','Authentication','Private key (PEM)','Key passphrase (optional)'])await expect(page.getByLabel(label,{exact:true})).toBeVisible();
 await expect(page.getByLabel('Host')).toHaveCount(0);
 await expect(page.getByText('Profiling runs on this warehouse and uses its credits.',{exact:false})).toBeVisible();
 await page.getByLabel('Authentication').selectOption('password');
 await expect(page.getByLabel('Password',{exact:true})).toBeVisible();
 await expect(page.getByLabel('Private key (PEM)')).toHaveCount(0);
 const refused=await page.evaluate(async()=>{const response=await fetch('/api/connections',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({connectorType:'snowflake',displayName:'Harbor cloud',snowflake:{account:'riverside-analytics',warehouse:'WH; DROP',database:'HARBOR',username:'svc',authMethod:'password',password:'x'}})});return {status:response.status,body:await response.json()};});
 expect(refused).toEqual({status:400,body:{error:'snowflake_credentials_invalid'}});
});

test('connector_add_shows_the_grants_each_type_needs_with_its_metadata_only_grant',async({page})=>{
 // K42: read grants, plus the metadata-only grant on types whose catalog hides objects the login cannot read.
 await signIn(page,'phase1-profile@synthetic.example');
 await page.getByRole('link',{name:/Connectors/}).click();
 await page.locator('.page-heading').getByRole('button',{name:/Add connector/}).click();
 await page.getByLabel('Source type').selectOption('snowflake');
 await page.getByLabel('Database',{exact:true}).fill('HARBOR');await page.getByLabel('Role (optional)',{exact:true}).fill('READER_ROLE');await page.getByLabel('Warehouse',{exact:true}).fill('ANALYTICS_WH');
 await page.getByText('Grants this login needs',{exact:true}).click();
 await expect(page.getByLabel('Read access grants')).toContainText('GRANT USAGE ON WAREHOUSE ANALYTICS_WH TO ROLE READER_ROLE;');
 await expect(page.getByLabel('Metadata-only grants')).toContainText('GRANT REFERENCES ON ALL TABLES IN DATABASE HARBOR TO ROLE READER_ROLE;');
 await expect(page.getByRole('button',{name:'Copy metadata grant'})).toBeVisible();
 await page.getByLabel('Source type').selectOption('postgres');
 await page.getByText('Grants this login needs',{exact:true}).click();
 await expect(page.getByLabel('Read access grants')).toContainText('GRANT SELECT ON ALL TABLES IN SCHEMA');
 await expect(page.getByLabel('Metadata-only grants')).toHaveCount(0);
 await expect(page.getByText('PostgreSQL lists every table and view from its system catalog',{exact:false})).toBeVisible();
});

test('phase1_connector_add_offers_databricks_with_a_token_or_oauth_client',async({page})=>{
 // Decision 73: the form only. No Databricks workspace is reached; a malformed credential is refused before it is stored.
 await signIn(page,'phase1-profile@synthetic.example');
 await page.getByRole('link',{name:/Connectors/}).click();
 await page.locator('.page-heading').getByRole('button',{name:/Add connector/}).click();
 await page.getByLabel('Source type').selectOption('databricks');
 await expect(page.getByRole('heading',{name:'Add a Databricks source'})).toBeVisible();
 for(const label of ['Server hostname','HTTP path','Catalog','Schemas (optional)','Authentication','Access token'])await expect(page.getByLabel(label,{exact:true})).toBeVisible();
 await expect(page.getByLabel('Host',{exact:true})).toHaveCount(0);
 await expect(page.getByText('Profiling runs on this SQL warehouse and uses its compute.',{exact:false})).toBeVisible();
 await page.getByLabel('Authentication').selectOption('oauth_m2m');
 for(const label of ['Client ID','Client secret'])await expect(page.getByLabel(label,{exact:true})).toBeVisible();
 await expect(page.getByLabel('Access token')).toHaveCount(0);
 const refused=await page.evaluate(async()=>{const response=await fetch('/api/connections',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({connectorType:'databricks',displayName:'Harbor lakehouse',databricks:{host:'adb-1.2.azuredatabricks.net',httpPath:'/sql/1.0/warehouses/wh1; DROP',catalog:'harbor',authMethod:'pat',token:'not-a-real-token'}})});return {status:response.status,body:await response.json()};});
 expect(refused).toEqual({status:400,body:{error:'databricks_credentials_invalid'}});
});

test('connector_test_gives_a_specific_reason_and_a_write_capable_login_needs_connect_anyway',async({page})=>{
 // Decision 75. The API's answers are stubbed here (no Snowflake account is reached); the connector and API behaviour
 // behind them is proved with faked drivers in tests/contracts/c2_connection_test_failures_are_specific and
 // c2_write_capable_login_needs_connect_anyway.
 await signIn(page,'phase1-profile@synthetic.example');
 const id='00000000-0000-4000-8000-000000000075';
 let test:{status:number;body:unknown}={status:400,body:{error:'snowflake_password_sign_in_refused',step:'connecting'}};
 let activated:unknown=null;
 const drafts:Array<Record<string,unknown>>=[];
 await page.route('**/api/connections',async(route)=>{if(route.request().method()==='POST'){drafts.push(route.request().postDataJSON());await route.fulfill({status:201,json:{connectionId:id,status:'draft',connectorType:'snowflake',sourceName:'Harbor cloud'}});}else await route.fallback();});
 await page.route(`**/api/connections/${id}/test`,route=>route.fulfill({status:test.status,json:test.body}));
 await page.route(`**/api/connections/${id}/catalog`,route=>route.fulfill({status:200,json:{objects:[{qualifiedName:'FINANCE.LEDGER',type:'table'},{qualifiedName:'SALES.CUSTOMERS',type:'table'},{qualifiedName:'SALES.ORDERS',type:'table'}]}}));
 await page.route(`**/api/connections/${id}/activate`,async(route)=>{activated=route.request().postDataJSON();await route.fulfill({status:409,json:{error:'connection_write_capable_unconfirmed'}});});
 await page.getByRole('link',{name:/Connectors/}).click();
 await page.locator('.page-heading').getByRole('button',{name:/Add connector/}).click();
 await page.getByLabel('Source type').selectOption('snowflake');
 // Cancel is a secondary button, not filled like Test connection.
 const fill=(name:string)=>page.locator('.ui-modal').getByRole('button',{name,exact:true}).evaluate(element=>getComputedStyle(element).backgroundColor);
 expect(await fill('Test connection')).toBe('rgb(90, 103, 216)');
 expect(await fill('Cancel')).toBe('rgb(255, 255, 255)');
 await page.getByLabel('Connection name').fill('Harbor cloud');
 for(const [label,value] of [['Account','riverside-analytics'],['Warehouse','ANALYTICS_WH'],['Database','HARBOR'],['Role (optional)','ACCOUNTADMIN'],['Username','svc_reader']] as const)await page.getByLabel(label,{exact:true}).fill(value);
 await page.getByLabel('Authentication').selectOption('password');
 await page.getByLabel('Password',{exact:true}).fill('not-a-real-password');
 await page.getByRole('button',{name:'Test connection'}).click();
 await expect(page.getByRole('alert')).toHaveText(/Snowflake refused the password sign-in\..*use key pair authentication instead\./);
 await expect(page.getByText('Something went wrong',{exact:false})).toHaveCount(0);
 // An administrative role: a warning with "Connect anyway", never a refusal.
 test={status:200,body:{ok:true,capabilities:['discover','profile'],readOnly:false,writeAccess:{reason:'administrative_role'}}};
 await page.getByRole('button',{name:'Test connection'}).click();
 await expect(page.getByRole('heading',{name:'This login can create or change objects'})).toBeVisible();
 // The retry reuses the draft the first, failed test made, so drafts do not pile up.
 expect(drafts.map(body=>body.draftConnectionId)).toEqual([undefined,id]);
 await expect(page.getByText('This role can create or change objects. Scale Insyght only reads, and every statement goes through the SQL guard, but a read-only role is safer.',{exact:true})).toBeVisible();
 await expect(page.getByText('The role is an administrative role.',{exact:false})).toBeVisible();
 expect(await fill('Cancel')).toBe('rgb(255, 255, 255)');
 await page.getByRole('button',{name:'Connect anyway'}).click();
 // The scope step lists the catalog (bug: it showed one unticked box that nothing read, and profiled everything).
 await expect(page.getByRole('radiogroup',{name:'Scope for SALES'})).toBeVisible();
 await expect(page.locator('.scope-step__totals')).toHaveText('3 to profile · 0 list only · 0 excluded');
 await page.getByRole('radiogroup',{name:'Scope for SALES'}).getByRole('radio',{name:'List only'}).click();
 await page.getByRole('button',{name:/SALES/}).click();
 await page.getByRole('radiogroup',{name:'Scope for SALES.ORDERS'}).getByRole('radio',{name:'Profile and query'}).click();
 await expect(page.locator('.scope-step__totals')).toHaveText('2 to profile · 1 list only · 0 excluded');
 await page.getByRole('button',{name:'Start profiling'}).click();
 await expect.poll(()=>activated).toEqual({scope:[{qualifiedName:'SALES.CUSTOMERS',objectType:'table',scopeMode:'list_only'}],connectAnyway:true});
 await page.keyboard.press('Escape');
 // The connector card shows the choice.
 await page.route('**/api/connections',async(route)=>{if(route.request().method()!=='GET')return route.fallback();const response=await route.fetch();const body=await response.json() as {connections:Array<Record<string,unknown>>};
  await route.fulfill({response,json:{...body,connections:[{connectionId:id,connectorType:'snowflake',status:'active',displayName:'Harbor cloud',agentId:'00000000-0000-4000-8000-000000000076',lastJobState:'COMPLETED',lastJobAt:new Date().toISOString(),writeCapableLogin:'administrative_role'},...body.connections]}});});
 await page.reload();
 await expect(page.locator('.connector-card-status').getByText('Write-capable login',{exact:true}).first()).toBeVisible();
});

test('scope_step_never_profiles_what_is_not_chosen',async({page})=>{
 // The add flow's scope step: excluding everything connects and lists names only, never "Start profiling".
 await signIn(page,'phase1-profile@synthetic.example');
 const id='00000000-0000-4000-8000-000000000077';
 let activated:unknown=null;
 await page.route('**/api/connections',async(route)=>{if(route.request().method()==='POST')await route.fulfill({status:201,json:{connectionId:id,status:'draft',connectorType:'postgres',sourceName:'Keystone'}});else await route.fallback();});
 await page.route(`**/api/connections/${id}/test`,route=>route.fulfill({status:200,json:{ok:true,capabilities:['discover','profile'],readOnly:true}}));
 await page.route(`**/api/connections/${id}/catalog`,route=>route.fulfill({status:200,json:{objects:[{qualifiedName:'public.encounters',type:'table'},{qualifiedName:'public.patients',type:'table'},{qualifiedName:'public.v_census',type:'view'}]}}));
 await page.route(`**/api/connections/${id}/activate`,async(route)=>{activated=route.request().postDataJSON();await route.fulfill({status:409,json:{error:'connection_retired'}});});
 await page.getByRole('link',{name:/Connectors/}).click();
 await page.locator('.page-heading').getByRole('button',{name:/Add connector/}).click();
 await page.getByLabel('Connection name').fill('Keystone');
 for(const [label,value] of [['Host','127.0.0.1'],['Port','5432'],['Database','keystone'],['Username','reader'],['Password','not-a-real-password']] as const)await page.getByLabel(label,{exact:true}).fill(value);
 await page.getByRole('button',{name:'Test connection'}).click();
 await expect(page.getByRole('heading',{name:'Choose scope'})).toBeVisible();
 await expect(page.getByText('2 tables · 1 view',{exact:true})).toBeVisible();
 await expect(page.getByRole('checkbox')).toHaveCount(0);
 await page.getByRole('radiogroup',{name:'Scope for public'}).getByRole('radio',{name:'Exclude'}).click();
 await expect(page.getByRole('button',{name:'Start profiling'})).toHaveCount(0);
 await page.getByRole('button',{name:'Connect and list names only'}).click();
 await expect.poll(()=>(activated as {scope?:unknown[]}|null)?.scope?.length).toBe(3);
 expect((activated as {scope:Array<{scopeMode:string}>}).scope.every(rule=>rule.scopeMode==='exclude')).toBe(true);
});

test('connector_card_refreshes_a_queued_profile_and_always_offers_run_profile_now',async({page})=>{
 // Finding 2: the card read the job list once and kept showing "Profile queued" after the profile completed.
 await signIn(page,'phase1-profile@synthetic.example');
 const id='00000000-0000-4000-8000-000000000078';
 let state='QUEUED';
 await page.route('**/api/connections',async(route)=>{if(route.request().method()!=='GET')return route.fallback();const response=await route.fetch();const body=await response.json() as {connections:Array<Record<string,unknown>>};
  const at=new Date().toISOString();
  await route.fulfill({response,json:{...body,connections:[{connectionId:id,connectorType:'snowflake',status:'active',displayName:'Harbor cloud',agentId:'00000000-0000-4000-8000-000000000079',lastJobState:state,lastJobAt:at,lastCompletedAt:state==='QUEUED'?null:at},...body.connections]}});});
 await page.getByRole('link',{name:/Connectors/}).click();
 const card=page.locator('article').filter({hasText:'Harbor cloud'});
 await expect(card).toContainText('Profile queued');
 await expect(card.getByRole('button',{name:'Run profile now'})).toBeVisible();
 state='COMPLETED';
 await expect(card).toContainText('Profiled',{timeout:15_000});
 await expect(card).toContainText('Last profile: completed');
 await expect(card.getByRole('button',{name:'Run profile now'})).toBeVisible();
 // A nightly run skipped on a suspended warehouse says so, with the last completed profile.
 state='CANCELLED';
 await page.route('**/api/connections',async(route)=>{if(route.request().method()!=='GET')return route.fallback();const response=await route.fetch();const body=await response.json() as {connections:Array<Record<string,unknown>>};
  await route.fulfill({response,json:{...body,connections:[{connectionId:id,connectorType:'snowflake',status:'active',displayName:'Harbor cloud',agentId:'00000000-0000-4000-8000-000000000079',lastJobState:'CANCELLED',lastJobFailure:'source_warehouse_suspended',lastJobAt:new Date().toISOString(),lastCompletedAt:'2026-11-30T10:43:00Z'},...body.connections]}});});
 await page.getByRole('link',{name:/Home/}).first().click();
 await page.getByRole('link',{name:/Connectors/}).click();
 await expect(card).toContainText('Skipped: warehouse suspended');
 await expect(card).toContainText('the warehouse was suspended or stopped');
 await expect(card).toContainText('Last completed profile: 30 Nov');
 await expect(card.getByRole('button',{name:'Run profile now'})).toBeVisible();
});

test('empty_home_never_starts_an_answer_or_returns_fixture_data',async({page})=>{
 await signIn(page,'phase1-search@synthetic.example');
 await expect(page.getByRole('heading',{name:'Connect a source to get started'})).toBeVisible();
 let runRequests=0;
 page.on('request',request=>{if(request.method()==='POST'&&new URL(request.url()).pathname==='/api/runs')runRequests+=1;});
 await expect(page.getByRole('button',{name:'Send question'})).toBeDisabled();
 expect(runRequests).toBe(0);
 await expect(page.locator('body')).not.toContainText(/golden:|Prototype · example data/i);
});

test('phase2_home_on_an_empty_tenant_prompts_for_a_real_source_instead_of_answers',async({page})=>{
 await signIn(page,'phase2-owner@synthetic.example');
 await expect(page.getByRole('heading',{name:'Good afternoon'})).toBeVisible();
 await expect(page.getByRole('heading',{name:'Connect a source to get started'})).toBeVisible();
 await expect(page.getByRole('button',{name:'Send question'})).toBeDisabled();
});

test('phase0_collapsed_sidebar_shows_every_item_expands_by_keyboard_and_opens_the_profile_menu_beside_it',async({page})=>{
 await page.setViewportSize({width:1440,height:900});
 await signInToTestWorkspace(page,'phase0-login@synthetic.example');
 // A closed Platform group must still show its icons in the strip.
 const platform=page.getByRole('button',{name:/^Platform/});
 if(await platform.getAttribute('aria-expanded')==='true')await platform.click();
 await page.getByRole('button',{name:'Collapse sidebar'}).click();
 const expand=page.getByRole('button',{name:'Expand sidebar'});
 await expect(expand).toBeVisible();
 const nav=page.getByRole('navigation',{name:'Main navigation'});
 for(const label of ['Home','Connectors','Dictionary','Lineage','Agents','BI reports','Approval matrix','Controls']){
  const link=nav.getByRole('link',{name:label,exact:true});
  await expect(link).toBeVisible();
  await link.hover();await expect(page.getByRole('tooltip')).toHaveText(label);
 }
 // Hub integrations stays off the sidebar until phase 4 is reviewed; its page is still at /hub.
 await expect(nav.getByRole('link',{name:'Hub integrations'})).toHaveCount(0);
 await expect(page.getByRole('button',{name:'New chat'})).toBeVisible();
 // Tooltips follow keyboard focus too.
 await nav.getByRole('link',{name:'Approval matrix'}).focus();await expect(page.getByRole('tooltip')).toHaveText('Approval matrix');
 await page.screenshot({path:'docs/acceptance/shell/collapsed-sidebar-tooltip.png'});
 // The profile menu opens fully beside the strip: every item is the topmost element at its own centre.
 await page.getByRole('button',{name:/^Account menu/}).click();
 const menu=page.getByRole('menu',{name:'Account'});
 const strip=(await page.locator('.sidebar').boundingBox())!;const box=(await menu.boundingBox())!;
 expect(box.x).toBeGreaterThanOrEqual(strip.x+strip.width);
 for(const item of await menu.getByRole('menuitem').all()){
  await expect(item).toBeInViewport({ratio:1});
  expect(await item.evaluate(element=>{const rect=element.getBoundingClientRect();return element.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2));})).toBe(true);
 }
 await expect(menu.getByRole('menuitem').first()).toBeFocused();
 await page.screenshot({path:'docs/acceptance/shell/collapsed-sidebar-profile-menu.png'});
 await page.keyboard.press('Escape');await expect(menu).toBeHidden();
 await expect(page.getByRole('button',{name:/^Account menu/})).toBeFocused();
 // The collapsed state is remembered, and the strip expands from the keyboard.
 await page.reload();
 await expect(page.getByRole('button',{name:'Expand sidebar'})).toBeVisible();
 await page.getByRole('button',{name:'Expand sidebar'}).focus();await page.keyboard.press('Enter');
 await expect(page.getByRole('button',{name:'Collapse sidebar'})).toBeVisible();
 await expect(nav.getByText('Agents',{exact:true})).toBeHidden(); // Platform is still closed in the full sidebar, as the person left it
 await page.getByRole('button',{name:/^Platform/}).click();
 await page.reload();await expect(page.getByRole('button',{name:'Collapse sidebar'})).toBeVisible();
});

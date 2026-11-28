'use strict';
// Only report filters survive a follow-up. Old names, totals and alleged actions are never current evidence.
function normalize(value) {
  try {
    if(!value || typeof value!=='object' || Object.keys(value).some(k=>!['tool','args'].includes(k)))return null;
    const {tool,args}=value;if(!args||typeof args!=='object'||Array.isArray(args))return null;
    if(tool==='get_customer_report')return {tool,args:require('./operationalAiCustomerReports').options(args)};
    if(tool==='get_isolated_customers'){
      if(Object.keys(args).some(k=>!['minMonths','page'].includes(k)))return null;
      return {tool,args:require('./operationalAiCustomerLifecycle').isolationOptions(args)};
    }
    if(['get_financial_summary','get_inventory_summary','get_customer_summary','get_cashier_summary'].includes(tool)){
      if(Object.keys(args).some(k=>k!=='period')||typeof args.period!=='string')return null;
      return {tool,args:{period:require('./operationalAiReports').period(args.period).value}};
    }
  }catch{}
  return null;
}
function fromEvidence(evidence){
  if(!Array.isArray(evidence))return null;
  for(const row of [...evidence].reverse()){
    const r=row?.result;if(!r||r.error)continue;
    const args=row.tool==='get_customer_report'?r.query:row.tool==='get_isolated_customers'?{minMonths:r.minMonths,page:r.page}:{period:typeof r.period==='string'?r.period:r.period?.value};
    const result=normalize({tool:row.tool,args});if(result)return result;
  }
  return null;
}
module.exports={normalize,fromEvidence};

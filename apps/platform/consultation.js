'use strict';

async function example(route,input) {
  if (route!=='probes/shared-example') throw Error('Only synthetic examples are available.');
  const response=await fetch('/example/'+encodeURIComponent(input.coverage),{cache:'no-store'});
  if (!response.ok) throw Error('Could not verify this example. Try again.');
  return response.json();
}

function review() {
  window.openSharedPlan({api:example,rows:null,connect:()=>{}});
}
document.getElementById('review').addEventListener('click',review);
review();

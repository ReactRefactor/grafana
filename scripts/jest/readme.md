## Project setup

corepack enable    
corepack install    
yarn install --immutable    
yarn add -D tsx   



## Run tests as following 
$env:GRAFANA_FIBER_DUMP="1"
yarn jest public\\app\\features\\dashboard\\components\\ShareModal\\SharePublicDashboard\\SharePublicDashboard.test.tsx  --runInBand


export GRAFANA_FIBER_DUMP="1"
yarn jest public/app/features/dashboard/components/ShareModal/SharePublicDashboard/SharePublicDashboard.test.tsx  --runInBand
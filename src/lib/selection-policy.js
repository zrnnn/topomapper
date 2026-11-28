import {areaPlan,MAP_DETAIL_MULTIPLIER} from './area-plan.js';

export function selectionPolicy(bounds,mode='2d') {
  const {km2}=areaPlan(bounds);
  const buildingLimit=mode==='3d'?25:80;
  const pointBudget=(km2>25?60000:120000)*MAP_DETAIL_MULTIPLIER;
  return {
    km2,
    buildingLimit,
    buildingsRecommended:km2<=buildingLimit,
    minorRoadLimit:40,
    minorRoadsRecommended:km2<=40,
    overviewRecommended:km2>25,
    maxMapPoints:mode==='3d'?Math.min(140000,pointBudget):pointBudget
  };
}

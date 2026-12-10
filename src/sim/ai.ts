import type { AbilityDefinition, AbilitySlot, CombatEffect, Difficulty, DifficultyTuning, MatchRules, Vec2, } from '../content/types.js';
import { augmentChoicesForHero, availableAugmentSlots, pickArchetypeAugment } from '../content/augments.js';
import { SeededRng } from './rng.js';
import type { Simulation } from './simulation.js';
import type { DelayedAreaEntity, Entity, HeroEntity, MinionEntity, SimCommand, StructureEntity, } from './types.js';
import { add, clamp, copyVec, distance, distanceToSegment, isFiniteVec, length, normalize, projectPointOnSegment, rotate, scale, sub, } from './math.js';
type Intent = 'retreat' | 'fight' | 'farm' | 'push' | 'defend' | 'advance';
type TacticalRules = MatchRules & {
  tacticalUtilityAi?: boolean;
};
type TacticalAbility = AbilityDefinition & {
  pierce?: boolean;
};
const ABILITY_SLOTS: readonly AbilitySlot[] = ['Q', 'W', 'E', 'R'];
interface TrackedPosition {
  position: Vec2;
  velocity: Vec2;
  tick: number;
}
interface TowerThreat {
  tower: StructureEntity | null;
  inRange: boolean;
  nearBorder: boolean;
  lockedOnHero: boolean;
  alliedMinionsInTowerRange: number;
  mustExit: boolean;
}
interface ProjectileAimSolution {
  direction: Vec2;
  predicted: Vec2;
  blockingMinions: number;
  collateralMinions: number;
}
export interface HeroBotOptions {
  team: 0 | 1;
  slotIndex: number;
  difficulty: Difficulty;
  seed: number;
  enableAugments?: boolean;
}
/**
* Utility-driven bot. It observes the current simulation, chooses an intent,
* then emits ordinary SimCommands. It never mutates state and never receives a
* stat modifier from its difficulty: reaction delay, aim error, decision
* cadence and noise are the only differences.
*/
export class HeroBot {
  readonly team: 0 | 1;
  readonly slotIndex: number;
  readonly difficulty: Difficulty;
  readonly tuning: DifficultyTuning;
  private readonly enableAugments: boolean;
  private readonly rng: SeededRng;
  private nextDecisionTick = 0;
  private intent: Intent = 'advance';
  private firstSeen = new Map<number, number>();
  private tracked = new Map<number, TrackedPosition>();
  constructor(options: HeroBotOptions) {
    this.team = options.team;
    this.slotIndex = options.slotIndex;
    this.difficulty = options.difficulty;
    this.enableAugments = Boolean(options.enableAugments);
    this.rng = new SeededRng(options.seed);
    this.tuning = {
      reactionTicks: 0,
      decisionTicks: 0,
      aimErrorRadians: 0,
      aimErrorMeters: 0,
      decisionNoise: 0,
      castSkipChance: 0,
      comboChance: 0,
      mistakeChance: 0,
    };
  }
  think(sim: Simulation): SimCommand[] {
    const hero = sim.getHero(this.team, this.slotIndex);
    if (sim.catalog.rules.resetReactionOnDeath) {
      // Per-life reaction memory, not an action: invalidate even while unable to act.
      if (!hero || !hero.alive)
        this.firstSeen.clear();
      else
        for (const id of this.firstSeen.keys()) {
          const enemy = sim.getEntityById(id);
          if (!enemy || !enemy.alive || enemy.team === this.team)
            this.firstSeen.delete(id);
        }
    }
    if (!hero || !hero.alive || sim.status !== 'running') { return []; }
    const tuning = sim.catalog.difficulty[this.difficulty];
    Object.assign(this.tuning, tuning);
    const tick = sim.state.tick;
    const commands: SimCommand[] = [];
    const buy = this.itemCommand(sim, hero);
    if (buy) { commands.push(buy); }
    if (sim.catalog.version >= 11 && (sim.config.heroesPerTeam > 1 || this.enableAugments)) {
      const owned = hero.augments ?? [];
      if (owned.length < availableAugmentSlots(hero.level)) {
        const choices = augmentChoicesForHero(sim.seed, hero.id, owned.length, owned);
        const pick = pickArchetypeAugment(choices, hero.stats.attackRange, hero.definitionId);
        if (pick) {
          commands.push({ type: 'chooseAugment', heroId: hero.id, augmentId: pick });
        }
      }
    }
    if (!this.isTactical(sim)) { return this.thinkLegacy(sim, hero, tuning, tick, commands); }
    if (hero.cast || this.isStunnedActive(hero, tick)) { return commands; }
    this.observeEnemies(sim, tick);
    const towerThreat = this.analyzeTowerThreat(sim, hero, tick);
    const imminentArea = this.findThreateningDelayedArea(sim, hero, tick);
    const urgentTowerEscape = towerThreat.lockedOnHero && towerThreat.mustExit && this.difficulty !== 'low';
    const urgentAreaDodge = imminentArea !== null && this.difficulty === 'high';
    if (tick < this.nextDecisionTick && !urgentTowerEscape && !urgentAreaDodge) { return commands; }
    // Preserve an active v11 basic-attack windup when safe so last-hits and trades
    // actually release instead of cancelling 1-3 ticks before projectile commit.
    if (hero.basicAttack && !towerThreat.mustExit && !imminentArea) {
      const currentTarget = sim.getEntityById(hero.basicAttack.targetId);
      const effHpRatio = this.effectiveHpRatio(hero, tick);
      if (currentTarget &&
        currentTarget.alive &&
        currentTarget.team !== this.team &&
        !(currentTarget.kind === 'structure' && currentTarget.invulnerable) &&
        distance(hero.position, currentTarget.position) <=
          hero.stats.attackRange + currentTarget.radius + 0.1 &&
        effHpRatio >= 0.22) { return commands; }
    }
    this.nextDecisionTick = tick + Math.max(1, tuning.decisionTicks);
    if (this.rng.next() < tuning.mistakeChance) {
      const choices: Intent[] = ['retreat', 'fight', 'farm', 'push', 'defend', 'advance'];
      this.intent = this.rng.pick(choices);
    }
    else { this.intent = this.chooseTacticalIntent(sim, hero, tick, towerThreat); }
    switch (this.intent) {
      case 'retreat':
        commands.push(...this.tacticalRetreat(sim, hero, tick, towerThreat));
        break;
      case 'fight':
        commands.push(...this.tacticalFight(sim, hero, tick, towerThreat));
        break;
      case 'farm':
        commands.push(...this.tacticalFarm(sim, hero, tick, towerThreat));
        break;
      case 'push':
        commands.push(...this.tacticalPush(sim, hero, tick, towerThreat));
        break;
      case 'defend':
        commands.push(...this.tacticalDefend(sim, hero, tick, towerThreat));
        break;
      case 'advance':
        commands.push(...this.tacticalAdvance(sim, hero));
        break;
      default: {
        const exhaustive: never = this.intent;
        throw new Error(`unhandled intent ${String(exhaustive)}`);
      }
    }
    if (hero.stats.attackRange < 3.5 && sim.catalog.version === 12 && hero.basicAttack) {
      const hasCast = commands.some((c) => c.type === 'cast');
      return commands.filter((c) => c.type === 'buyItem' || (hasCast ? c.type === 'cast' : c.type !== 'attack'));
    }
    return commands;
  }
  private isTactical(sim: Simulation): boolean {
    const explicit = (sim.catalog.rules as TacticalRules).tacticalUtilityAi;
    return explicit ?? sim.catalog.version >= 11;
  }
  // ===========================================================================
  // Legacy v1-v10 Execution Path (100% bit-exact for historical replay hashes)
  // ===========================================================================
  private thinkLegacy(sim: Simulation, hero: HeroEntity, tuning: DifficultyTuning, tick: number, commands: SimCommand[]): SimCommand[] {
    if (hero.cast || this.isStunned(hero)) { return commands; }
    this.observeEnemies(sim, tick);
    if (tick < this.nextDecisionTick) { return commands; }
    this.nextDecisionTick = tick + Math.max(1, tuning.decisionTicks);
    if (this.rng.next() < tuning.mistakeChance) {
      const choices: Intent[] = ['retreat', 'fight', 'farm', 'push', 'defend', 'advance'];
      this.intent = this.rng.pick(choices);
    }
    else { this.intent = this.chooseIntent(sim, hero, tick); }
    switch (this.intent) {
      case 'retreat':
        commands.push(...this.retreat(sim, hero));
        break;
      case 'fight':
        commands.push(...this.fight(sim, hero));
        break;
      case 'farm':
        commands.push(...this.farm(sim, hero));
        break;
      case 'push':
        commands.push(...this.push(sim, hero));
        break;
      case 'defend':
        commands.push(...this.defend(sim, hero));
        break;
      case 'advance':
        commands.push(...this.advance(sim, hero));
        break;
      default: {
        const exhaustive: never = this.intent;
        throw new Error(`unhandled intent ${String(exhaustive)}`);
      }
    }
    return commands;
  }
  private itemCommand(sim: Simulation, hero: HeroEntity): SimCommand | null {
    const definition = sim.catalog.heroes[hero.definitionId];
    if (!definition) { return null; }
    for (const itemId of definition.itemBuild) {
      if (hero.items.includes(itemId)) { continue; }
      const item = sim.catalog.items[itemId];
      if (item && hero.gold >= item.cost) { return { type: 'buyItem', heroId: hero.id, itemId }; }
    }
    return null;
  }
  private observeEnemies(sim: Simulation, tick: number): void {
    const ownHero = sim.getHero(this.team, this.slotIndex);
    if (!ownHero) { return; }
    const seen = new Set<number>();
    for (const entity of sim.state.entities) {
      if (!entity.alive || entity.team === this.team || entity.kind === 'structure') { continue; }
      seen.add(entity.id);
      if (entity.kind === 'hero') {
        if (distance(entity.position, ownHero.position) <= 16) {
          if (!this.firstSeen.has(entity.id)) { this.firstSeen.set(entity.id, tick); }
        }
        else if (tick - (this.firstSeen.get(entity.id) ?? tick) > 90) { this.firstSeen.delete(entity.id); }
      }
      const previous = this.tracked.get(entity.id);
      let velocity: Vec2 = { x: 0, z: 0 };
      if (previous && tick > previous.tick) {
        const dt = (tick - previous.tick) / sim.catalog.rules.tickRate;
        if (dt > 0) {
          velocity = scale(sub(entity.position, previous.position), 1 / dt);
          if (Math.hypot(velocity.x, velocity.z) > 30) { velocity = { x: 0, z: 0 }; }
        }
      }
      this.tracked.set(entity.id, { position: copyVec(entity.position), velocity, tick });
    }
    for (const id of this.tracked.keys()) {
      if (!seen.has(id)) { this.tracked.delete(id); }
    }
  }
  private chooseIntent(sim: Simulation, hero: HeroEntity, tick: number): Intent {
    const tuning = sim.catalog.difficulty[this.difficulty];
    const hpRatio = hero.hp / hero.stats.maxHp;
    const enemyHeroes = this.enemyHeroes(sim, 17);
    const readyHeroes = enemyHeroes.filter((enemy) => this.isReactionReady(enemy.id, tick));
    const enemyMinions = this.enemyMinions(sim, 13);
    const ownMinions = this.ownMinions(sim, 14);
    const nextStructure = this.nextEnemyStructure(sim);
    const ownThreat = this.threatenedOwnStructure(sim);
    const nearOwnTower = this.nearFriendlyTower(sim, hero.position);
    const nearEnemyTower = this.nearEnemyTower(sim, hero.position);
    const alliedMinionsNearStructure = nextStructure
      ? this.ownMinions(sim, 13, nextStructure.position).length
      : 0;
    const averageEnemyHp = enemyHeroes.length > 0
      ? enemyHeroes.reduce((sum, enemy) => sum + enemy.hp / enemy.stats.maxHp, 0) / enemyHeroes.length
      : 1;
    let retreat = (hpRatio < 0.58 ? (0.58 - hpRatio) * 5.5 : 0) +
      (enemyHeroes.length > 0 ? 0.75 : 0) +
      (hpRatio < 0.3 ? 1.8 : 0) -
      Math.min(0.5, ownMinions.length * 0.08) -
      (nearOwnTower ? 0.45 : 0);
    let fight = readyHeroes.length > 0
      ? 1.55 +
        (hpRatio - averageEnemyHp) * 0.9 +
        (ownMinions.length - enemyMinions.length) * 0.045 +
        (nearOwnTower ? 0.35 : 0) -
        (nearEnemyTower ? 0.85 : 0)
      : -2;
    const farm = enemyMinions.length > 0 ? 0.95 + (enemyHeroes.length === 0 ? 0.35 : 0) : -0.4;
    const push = nextStructure && nextStructure.kind === 'structure'
      ? 0.72 +
        Math.min(1, alliedMinionsNearStructure * 0.12) +
        (enemyHeroes.length === 0 ? 0.55 : 0) -
        (nearEnemyTower ? 0.3 : 0)
      : -1;
    const defend = ownThreat ? 1.1 + (hpRatio > 0.35 ? 0.25 : -0.3) : -0.5;
    const advance = 0.48;
    const scores: Record<Intent, number> = { retreat, fight, farm, push, defend, advance };
    for (const key of Object.keys(scores) as Intent[]) {
      scores[key] += (this.rng.next() * 2 - 1) * tuning.decisionNoise;
    }
    if (hpRatio < 0.22 && enemyHeroes.some((enemy) => distance(enemy.position, hero.position) < 11)) {
      return 'retreat';
    }
    let best: Intent = 'advance';
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const key of Object.keys(scores) as Intent[]) {
      if (scores[key] > bestScore) {
        best = key;
        bestScore = scores[key];
      }
    }
    return best;
  }
  private retreat(sim: Simulation, hero: HeroEntity): SimCommand[] {
    const commands: SimCommand[] = [];
    const threats = this.enemyHeroes(sim, 14);
    const nearest = threats.sort((a, b) => distance(a.position, hero.position) - distance(b.position, hero.position))[0];
    if (nearest) {
      const away = normalize(sub(hero.position, nearest.position));
      const q = this.ability(sim, hero, 'Q');
      const w = this.ability(sim, hero, 'W');
      if (q && this.canUse(hero, q) && nearest.hp / nearest.stats.maxHp < 0.55) {
        const cast = q.targetType === 'enemyUnit'
          ? this.castAtUnit(hero, q, nearest)
          : this.castAtDirection(sim, hero, q, nearest);
        if (cast) { commands.push(cast); }
      }
      if (commands.length === 0 && w && this.canUse(hero, w) && distance(hero.position, nearest.position) < 9) {
        commands.push({
          type: 'cast',
          heroId: hero.id,
          slot: 'W',
          targetId: null,
          direction: w.targetType === 'direction' ? away : null,
          point: null,
        });
      }
    }
    const base = this.ownBase(sim);
    const goal = base
      ? add(base.position, { x: hero.team === 0 ? 12 : -12, z: 0 })
      : { x: hero.team === 0 ? -90 : 90, z: 0 };
    commands.push({ type: 'move', heroId: hero.id, point: goal });
    return commands;
  }
  private fight(sim: Simulation, hero: HeroEntity): SimCommand[] {
    const tick = sim.state.tick;
    const enemies = this.enemyHeroes(sim, 18).filter((enemy) => this.isReactionReady(enemy.id, tick));
    if (enemies.length === 0) { return this.farm(sim, hero); }
    const target = enemies.sort((a, b) => {
      const scoreA = distance(hero.position, a.position) + (a.hp / a.stats.maxHp) * 4;
      const scoreB = distance(hero.position, b.position) + (b.hp / b.stats.maxHp) * 4;
      return scoreA - scoreB;
    })[0];
    if (!target) { return this.advance(sim, hero); }
    return this.engageHero(sim, hero, target);
  }
  private engageHero(sim: Simulation, hero: HeroEntity, target: HeroEntity): SimCommand[] {
    const commands: SimCommand[] = [];
    const tuning = sim.catalog.difficulty[this.difficulty];
    const dist = distance(hero.position, target.position);
    const q = this.ability(sim, hero, 'Q');
    const w = this.ability(sim, hero, 'W');
    const e = this.ability(sim, hero, 'E');
    const r = this.ability(sim, hero, 'R');
    const targetHpRatio = target.hp / target.stats.maxHp;
    const heroHpRatio = hero.hp / hero.stats.maxHp;
    let cast: SimCommand | null = null;
    if (r && this.canUse(hero, r) && dist <= r.range && (targetHpRatio < 0.72 || heroHpRatio < 0.62)) {
      if (this.rng.next() < tuning.comboChance) { cast = this.castAtPoint(sim, hero, r, target); }
    }
    if (!cast &&
      e &&
      this.canUse(hero, e) &&
      dist <= e.range &&
      (e.delivery !== 'zone' || !this.hasOwnZoneNear(sim, hero, target.position))) {
      if (this.rng.next() < tuning.comboChance) { cast = this.castAtPoint(sim, hero, e, target); }
    }
    if (!cast && q && this.canUse(hero, q) && dist <= q.range) {
      if (q.targetType === 'enemyUnit') { cast = this.castAtUnit(hero, q, target); }
      else if (this.rng.next() < tuning.comboChance) { cast = this.castAtDirection(sim, hero, q, target); }
    }
    if (!cast && w && this.canUse(hero, w)) {
      if (w.targetType === 'self') {
        if (heroHpRatio < 0.82 && hero.shield <= 0) {
          cast = { type: 'cast', heroId: hero.id, slot: 'W', targetId: null, direction: null, point: null };
        }
      }
      else if (dist > hero.stats.attackRange + 1.2 && dist < w.maxDistance + 3) {
        if (this.rng.next() < tuning.comboChance) {
          cast = {
            type: 'cast',
            heroId: hero.id,
            slot: 'W',
            targetId: null,
            direction: this.aimDirection(sim, hero, target, w),
            point: null,
          };
        }
      }
    }
    if (cast) { commands.push(cast); }
    if (dist <= 17) { commands.push({ type: 'attack', heroId: hero.id, targetId: target.id }); }
    else { commands.push({ type: 'move', heroId: hero.id, point: target.position }); }
    return commands;
  }
  private farm(sim: Simulation, hero: HeroEntity): SimCommand[] {
    const minions = this.enemyMinions(sim, 12);
    if (minions.length === 0) { return this.advance(sim, hero); }
    const target = minions.sort((a, b) => {
      const lowHp = a.hp - b.hp;
      return lowHp !== 0 ? lowHp : distance(hero.position, a.position) - distance(hero.position, b.position);
    })[0];
    if (!target) { return this.advance(sim, hero); }
    const commands: SimCommand[] = [];
    const q = this.ability(sim, hero, 'Q');
    const e = this.ability(sim, hero, 'E');
    const nearby = minions.filter((minion) => distance(minion.position, target.position) < 3.5).length;
    if (e && this.canUse(hero, e) && nearby >= 2) {
      const cast = this.castAtPoint(sim, hero, e, target);
      if (cast) { commands.push(cast); }
    }
    else if (q && this.canUse(hero, q) && distance(hero.position, target.position) <= q.range) {
      const cast = q.targetType === 'enemyUnit'
        ? this.castAtUnit(hero, q, target)
        : this.castAtDirection(sim, hero, q, target);
      if (cast) { commands.push(cast); }
    }
    commands.push({ type: 'attack', heroId: hero.id, targetId: target.id });
    return commands;
  }
  private push(sim: Simulation, hero: HeroEntity): SimCommand[] {
    const structure = this.nextEnemyStructure(sim);
    if (!structure) { return this.advance(sim, hero); }
    const danger = this.enemyHeroes(sim, 11);
    const allies = this.ownMinions(sim, 12, structure.position);
    if (allies.length === 0 && danger.length > 0 && structure.hp / structure.maxHp > 0.35) {
      return this.advance(sim, hero);
    }
    const commands: SimCommand[] = [];
    if (danger.length === 0) {
      const q = this.ability(sim, hero, 'Q');
      if (q && this.canUse(hero, q) && distance(hero.position, structure.position) <= q.range) {
        const cast = q.targetType === 'enemyUnit'
          ? this.castAtUnit(hero, q, structure)
          : this.castAtDirection(sim, hero, q, structure);
        if (cast) { commands.push(cast); }
      }
    }
    commands.push({ type: 'attack', heroId: hero.id, targetId: structure.id });
    return commands;
  }
  private defend(sim: Simulation, hero: HeroEntity): SimCommand[] {
    const threat = this.threatenedOwnStructure(sim);
    const center = threat?.position ?? this.ownBase(sim)?.position ?? hero.position;
    const enemies = sim.state.entities.filter((entity): entity is Entity => entity.alive &&
      entity.team !== this.team &&
      entity.kind !== 'structure' &&
      distance(entity.position, center) <= 15);
    if (enemies.length === 0) { return this.advance(sim, hero); }
    const target = enemies.sort((a, b) => distance(a.position, hero.position) - distance(b.position, hero.position))[0];
    if (!target) { return this.advance(sim, hero); }
    if (target.kind === 'hero') { return this.engageHero(sim, hero, target); }
    const commands: SimCommand[] = [{ type: 'attack', heroId: hero.id, targetId: target.id }];
    const e = this.ability(sim, hero, 'E');
    if (e && this.canUse(hero, e) && distance(hero.position, target.position) <= e.range) {
      const cast = this.castAtPoint(sim, hero, e, target);
      if (cast) { commands.unshift(cast); }
    }
    return commands;
  }
  private advance(sim: Simulation, hero: HeroEntity): SimCommand[] {
    const ownMinions = this.ownMinions(sim, 28);
    const nextStructure = this.nextEnemyStructure(sim);
    const commands: SimCommand[] = [];
    if (nextStructure && ownMinions.length === 0) {
      const safe = this.safePushPoint(sim, hero);
      commands.push({ type: 'move', heroId: hero.id, point: safe });
      return commands;
    }
    if (ownMinions.length > 0) {
      const front = ownMinions.sort((a, b) => this.team === 0 ? b.position.x - a.position.x : a.position.x - b.position.x)[0];
      if (front) {
        const behind = add(front.position, { x: this.team === 0 ? -2.2 : 2.2, z: clamp(-front.position.z * 0.1, -1.2, 1.2) });
        commands.push({ type: 'move', heroId: hero.id, point: behind });
        return commands;
      }
    }
    commands.push({ type: 'move', heroId: hero.id, point: this.stagingPoint(sim, hero) });
    return commands;
  }
  // ===========================================================================
  // Deepened v11+ Tactical Utility AI
  // ===========================================================================
  private chooseTacticalIntent(sim: Simulation, hero: HeroEntity, tick: number, towerThreat: TowerThreat): Intent {
    const tuning = sim.catalog.difficulty[this.difficulty];
    const effHpRatio = this.effectiveHpRatio(hero, tick);
    const enemyHeroes = this.enemyHeroes(sim, 17);
    const readyHeroes = enemyHeroes.filter((enemy) => this.isReactionReady(enemy.id, tick));
    const safeMinions = this.safeFarmMinions(sim, hero);
    const ownMinions = this.ownMinions(sim, 14);
    const nextStructure = this.nextEnemyStructure(sim);
    const ownThreat = this.threatenedOwnStructure(sim);
    const nearOwnTower = this.nearFriendlyTower(sim, hero.position);
    const diveTarget = this.findDiveExecuteTarget(sim, hero, tick);
    const heroDef = sim.catalog.heroes[hero.definitionId];
    const isFullBuild = heroDef !== undefined &&
      heroDef.itemBuild.length > 0 && heroDef.itemBuild.every((itemId) => hero.items.includes(itemId));
    const goldNeedScale = isFullBuild && hero.level >= 12 ? 0.22 : isFullBuild ? 0.5 : 1.0;
    // Last-hit analysis
    const lastHitMinions = safeMinions.filter((m) => this.isLastHittable(hero, m));
    const closeLastHits = lastHitMinions.filter((m) => distance(hero.position, m.position) <= hero.stats.attackRange + m.radius + 2.4);
    const hasSiegeLastHit = lastHitMinions.some((m) => m.minionKind === 'siege');
    // Primary enemy hero assessment (consider all visible enemy heroes for relative HP comparison too)
    const nearestEnemy = enemyHeroes[0] ?? null;
    const bestEnemy = this.selectBestHeroTarget(sim, hero, readyHeroes, tick);
    const refEnemy = bestEnemy ?? nearestEnemy;
    const refEnemyHpRatio = refEnemy
      ? (refEnemy.hp + this.activeShield(refEnemy, tick) * 0.6) / refEnemy.stats.maxHp
      : 1;
    const bestEnemyHpRatio = bestEnemy
      ? (bestEnemy.hp + this.activeShield(bestEnemy, tick) * 0.6) / bestEnemy.stats.maxHp
      : 1;
    const bestEnemyCc = bestEnemy ? this.controlState(bestEnemy, tick) : { stunned: false, slowed: false };
    const targetUnderEnemyTower = bestEnemy
      ? this.wouldEngageTriggerEnemyTower(sim, hero, bestEnemy)
      : false;
    const canExecuteEnemy = bestEnemy !== null &&
      bestEnemy.hp + this.activeShield(bestEnemy, tick) <=
        this.estimateImmediateBurst(sim, hero, bestEnemy, tick) * 1.05;
    const hasHpLead = refEnemy !== null && effHpRatio >= refEnemyHpRatio + 0.04;
    // Structure & enemy tower minion cover assessment
    const guardTower = nextStructure ? this.guardingEnemyTower(sim, nextStructure) : null;
    const minionsInGuardTower = guardTower
      ? this.alliedMinionsInTower(sim, guardTower).length
      : nextStructure
        ? this.ownMinions(sim, 14, nextStructure.position).length
        : 0;
    const unbufferedMinionAggro = this.enemyMinions(sim, 7.2).length >= 2 && ownMinions.length === 0;
    const hasActiveThreat = enemyHeroes.length > 0 || towerThreat.inRange || towerThreat.lockedOnHero || unbufferedMinionAggro;
    // In uniform-regen matches (no fountain heal), if both heroes are low HP, the healthier
    // or executable-advantage hero presses the advantage instead of mutually stalemating.
    const lowHpCautionScale = hasHpLead && !towerThreat.mustExit ? 0.28 : 1.0;
    let retreat = hasActiveThreat
      ? ((effHpRatio < 0.5 ? (0.5 - effHpRatio) * 5.6 : 0) +
        (effHpRatio < 0.25 ? 2.0 : 0)) *
        lowHpCautionScale +
        (enemyHeroes.length > 0 && effHpRatio < 0.58 && !hasHpLead ? 0.55 : 0) -
        (canExecuteEnemy && !towerThreat.mustExit ? 1.8 : 0) -
        Math.min(0.45, ownMinions.length * 0.08) -
        (nearOwnTower ? 0.5 : 0)
      : -0.6;
    if (towerThreat.lockedOnHero) { retreat += diveTarget ? -0.35 : 4.8; }
    else if (towerThreat.inRange && towerThreat.alliedMinionsInTowerRange <= 1) {
      retreat += diveTarget ? -0.2 : 3.8;
    }
    else if (towerThreat.nearBorder && towerThreat.alliedMinionsInTowerRange <= 1 && ownMinions.length === 0) {
      retreat += 1.3;
    }
    let fight = -2;
    if (bestEnemy) {
      const executeBonus = canExecuteEnemy ? 1.45 : bestEnemyHpRatio < 0.35 ? 0.72 : 0;
      const ccBonus = bestEnemyCc.stunned ? 0.75 : bestEnemyCc.slowed ? 0.4 : 0;
      const towerPenalty = targetUnderEnemyTower && !diveTarget
        ? 2.65
        : towerThreat.inRange && towerThreat.alliedMinionsInTowerRange <= 1 && !diveTarget
          ? 3.0
          : 0;
      let teamSynergyFight = 0;
      if (sim.config.heroesPerTeam > 1) {
        const alliesNear = this.alliedHeroes(sim, hero, 13.5);
        const numbersDelta = (alliesNear.length + 1) - enemyHeroes.filter((e) => distance(e.position, hero.position) <= 13.5).length;
        teamSynergyFight += clamp(numbersDelta * 0.42, -0.75, 0.95);
        const allyEngaged = alliesNear.some((ally) => ally.targetId === bestEnemy.id || ally.basicAttack?.targetId === bestEnemy.id || distance(ally.position, bestEnemy.position) <= ally.stats.attackRange + 1.6);
        if (allyEngaged && !towerThreat.mustExit) teamSynergyFight += 0.38;
        const injuredAllyUnderAttack = alliesNear.some((ally) => ally.hp / ally.stats.maxHp < 0.5 && (bestEnemy.targetId === ally.id || bestEnemy.basicAttack?.targetId === ally.id));
        if (injuredAllyUnderAttack && !towerThreat.mustExit) teamSynergyFight += 0.52;
        if (numbersDelta < 0 && effHpRatio < 0.65 && !canExecuteEnemy) retreat += Math.min(1.1, -numbersDelta * 0.48);
      }
      fight =
        1.55 +
          (effHpRatio - bestEnemyHpRatio) * 1.15 +
          (ownMinions.length - safeMinions.length) * 0.045 +
          (nearOwnTower ? 0.45 : 0) +
          executeBonus +
          ccBonus +
          teamSynergyFight -
          towerPenalty;
      if (hero.stats.attackRange < 3.5) {
        const enemyDist = distance(hero.position, bestEnemy.position);
        const hasSpeedStatus = hero.statuses.some((s) => s.kind === 'speed' && s.expiresTick > tick);
        let hasDashWindow = false;
        let hasBulwarkSpeed = hasSpeedStatus;
        for (const slot of ABILITY_SLOTS) {
          const ab = this.ability(sim, hero, slot);
          if (!ab || !this.canUse(hero, ab))
            continue;
          if (ab.delivery === 'dash' && ab.radius > 0 && enemyDist <= ab.maxDistance + ab.radius * 0.65 + 1.4) {
            hasDashWindow = true;
          }
          if (ab.targetType === 'self' && this.hasEffect(ab, 'speed') && enemyDist <= 8.2) {
            hasBulwarkSpeed = true;
          }
        }
        if (hasDashWindow && !targetUnderEnemyTower && effHpRatio >= 0.45) {
          fight += 0.32;
        }
        else if (!hasDashWindow &&
          !hasBulwarkSpeed &&
          enemyDist > 5.4 &&
          !canExecuteEnemy &&
          bestEnemyHpRatio >= 0.4 &&
          !bestEnemyCc.stunned &&
          !bestEnemyCc.slowed) {
          fight -= safeMinions.length > 0 ? 0.85 : 0.42;
        }
      }
    }
    let farm = -0.5;
    if (safeMinions.length > 0) {
      farm =
        0.96 +
          (readyHeroes.length === 0 ? 0.38 : 0) +
          ((lastHitMinions.length > 0 ? 0.72 : 0) +
            (closeLastHits.length > 0 ? 0.45 : 0) +
            (hasSiegeLastHit ? 0.35 : 0)) *
            goldNeedScale -
          (towerThreat.mustExit ? 3.2 : 0);
    }
    let push = -1.2;
    if (nextStructure && nextStructure.kind === 'structure') {
      const canFinishLowStructure = nextStructure.hp <= this.effectiveBasicDamage(hero, nextStructure) * 3.5 &&
        effHpRatio > 0.38 && readyHeroes.length === 0;
      const isOuterTower = nextStructure.definitionId === 'blue-outer-tower' || nextStructure.definitionId === 'red-outer-tower';
      const contestingWavePenalty = isOuterTower && sim.timeSeconds < 320
        ? Math.min(0.58, safeMinions.length * 0.17)
        : safeMinions.length >= 3 && nextStructure.structureKind === 'tower' && !isFullBuild
          ? 0.18
          : 0;
      const lateSiegeTempo = (sim.timeSeconds >= 420 ? 0.36 : 0) +
        (sim.timeSeconds >= 560 ? 0.35 : 0) +
        (isFullBuild ? 0.32 : 0);
      if (guardTower && minionsInGuardTower <= 1 && !canFinishLowStructure) { push = -1.8; }
      else if (!guardTower) {
        if (minionsInGuardTower === 0 && !canFinishLowStructure && effHpRatio < 0.45) { push = -0.8; }
        else {
          push =
            1.45 +
              lateSiegeTempo +
              Math.min(0.55, minionsInGuardTower * 0.14) +
              (readyHeroes.length === 0 ? 0.7 : -0.2) -
              contestingWavePenalty -
              (towerThreat.mustExit ? 3.0 : 0);
        }
      }
      else {
        push =
          1.32 +
            lateSiegeTempo +
            Math.min(0.9, minionsInGuardTower * 0.18) +
            (readyHeroes.length === 0
              ? 0.72
              : targetUnderEnemyTower && !diveTarget
                ? 0.75
                : -0.15) -
            contestingWavePenalty -
            (towerThreat.mustExit ? 3.5 : 0);
      }
    }
    if (sim.config.heroesPerTeam > 1 && nextStructure && !towerThreat.mustExit) {
      const alliesSiege = this.alliedHeroes(sim, hero, 15).length + 1;
      const enemiesSiege = readyHeroes.filter((e) => distance(e.position, nextStructure.position) <= 15).length;
      if (alliesSiege >= enemiesSiege + 1 && minionsInGuardTower >= 2) {
        push += Math.min(1.05, (alliesSiege - enemiesSiege) * 0.48);
      }
    }
    const defend = ownThreat ? 1.25 + (effHpRatio > 0.32 ? 0.28 : -0.35) : -0.5;
    const advance = 0.52;
    const scores: Record<Intent, number> = { retreat, fight, farm, push, defend, advance };
    for (const key of Object.keys(scores) as Intent[]) {
      scores[key] += (this.rng.next() * 2 - 1) * tuning.decisionNoise;
    }
    if (towerThreat.mustExit && !diveTarget) { return 'retreat'; }
    if (effHpRatio < 0.2 &&
      !hasHpLead &&
      !canExecuteEnemy &&
      enemyHeroes.some((enemy) => distance(enemy.position, hero.position) < 11.5)) { return 'retreat'; }
    let best: Intent = 'advance';
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const key of Object.keys(scores) as Intent[]) {
      if (scores[key] > bestScore) {
        best = key;
        bestScore = scores[key];
      }
    }
    return best;
  }
  private tacticalRetreat(sim: Simulation, hero: HeroEntity, tick: number, towerThreat: TowerThreat): SimCommand[] {
    const commands: SimCommand[] = [];
    const threats = this.enemyHeroes(sim, 14).sort((a, b) => distance(a.position, hero.position) - distance(b.position, hero.position));
    const nearest = threats[0] ?? null;
    const retreatGoal = this.computeRetreatGoal(sim, hero, towerThreat);
    const retreatDir = this.safeDirection(hero.position, retreatGoal, hero);
    let cast: SimCommand | null = null;
    const closeHeroThreat = nearest !== null && distance(hero.position, nearest.position) < 8.5;
    const hazardThreat = this.findThreateningDelayedArea(sim, hero, tick) !== null;
    const effHp = this.effectiveHpRatio(hero, tick);
    for (const slot of ABILITY_SLOTS) {
      const ability = this.ability(sim, hero, slot);
      if (!ability || !this.canUse(hero, ability))
        continue;
      const hasShield = this.hasEffect(ability, 'shield');
      if (ability.targetType === 'self' && (hasShield || this.hasEffect(ability, 'speed'))) {
        const wantSelfShield = towerThreat.lockedOnHero ||
          hazardThreat || (closeHeroThreat && effHp < 0.72) || (towerThreat.inRange && effHp < 0.72);
        if (wantSelfShield && (hero.shield <= 10 || !hasShield)) {
          cast = { type: 'cast', heroId: hero.id, slot, targetId: null, direction: null, point: null };
          break;
        }
      }
      else if (ability.delivery === 'dash' && ability.targetType === 'direction') {
        const wantDashEscape = towerThreat.lockedOnHero || hazardThreat || (closeHeroThreat && effHp < (hasShield ? 0.65 : 0.48));
        if (wantDashEscape) {
          const dest = add(hero.position, scale(retreatDir, ability.maxDistance));
          if (!this.isPointInUnsafeEnemyTower(sim, hero, dest)) {
            cast = { type: 'cast', heroId: hero.id, slot, targetId: null, direction: retreatDir, point: null };
            break;
          }
        }
      }
    }
    if (!cast &&
      nearest &&
      !towerThreat.inRange &&
      !towerThreat.lockedOnHero &&
      effHp > 0.24 &&
      (nearest.hp / nearest.stats.maxHp < 0.5 || distance(hero.position, nearest.position) < 7.5)) {
      for (const slot of ABILITY_SLOTS) {
        const ability = this.ability(sim, hero, slot);
        if (!ability || !this.canUse(hero, ability) || ability.slot === 'R')
          continue;
        if (!this.hasEffect(ability, 'slow') && !this.hasEffect(ability, 'stun') && slot !== 'Q')
          continue;
        if (ability.targetType === 'enemyUnit') { cast = this.castAtUnit(hero, ability, nearest); }
        else if (ability.delivery === 'projectile' && ability.targetType === 'direction') {
          const aim = this.tacticalAimProjectile(sim, hero, nearest, ability, tick);
          if (aim && (this.isPiercing(ability) || aim.blockingMinions === 0)) {
            cast = { type: 'cast', heroId: hero.id, slot, targetId: null, direction: aim.direction, point: null };
          }
        }
        if (cast)
          break;
      }
    }
    if (cast) {
      commands.push(cast);
      const castAbility = cast.type === 'cast' ? this.ability(sim, hero, cast.slot) : null;
      if (castAbility && (castAbility.castTime > 0 || this.hasEffect(castAbility, 'damage'))) { return commands; }
    }
    this.pushValidMove(sim, hero, retreatGoal, commands);
    return commands;
  }
  private tacticalFight(sim: Simulation, hero: HeroEntity, tick: number, towerThreat: TowerThreat): SimCommand[] {
    const enemies = this.enemyHeroes(sim, 18).filter((enemy) => this.isReactionReady(enemy.id, tick));
    const target = this.selectBestHeroTarget(sim, hero, enemies, tick);
    if (!target) { return this.tacticalFarm(sim, hero, tick, towerThreat); }
    return this.tacticalEngageHero(sim, hero, target, tick, towerThreat);
  }
  private selectBestHeroTarget(sim: Simulation, hero: HeroEntity, enemies: readonly HeroEntity[], tick: number): HeroEntity | null {
    if (enemies.length === 0)
      return null;
    let best: HeroEntity | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const candidate of enemies) {
      const dist = distance(hero.position, candidate.position);
      const hpFrac = (candidate.hp + this.activeShield(candidate, tick) * 0.6) / candidate.stats.maxHp;
      const cc = this.controlState(candidate, tick);
      const towerGuarded = this.wouldEngageTriggerEnemyTower(sim, hero, candidate) ? 5.5 : 0;
      const ccDiscount = cc.stunned ? -3.0 : cc.slowed ? -1.5 : 0;
      let focusDiscount = 0;
      if (sim.config.heroesPerTeam > 1) {
        const allies = this.alliedHeroes(sim, hero, 16);
        for (const ally of allies) {
          if (ally.targetId === candidate.id || ally.basicAttack?.targetId === candidate.id || distance(ally.position, candidate.position) <= ally.stats.attackRange + 1.4) {
            focusDiscount -= 2.35;
          }
          if (ally.hp / ally.stats.maxHp < 0.48 && (candidate.targetId === ally.id || candidate.basicAttack?.targetId === ally.id) && dist <= 10.5) {
            focusDiscount -= 2.15;
          }
        }
      }
      const score = dist + hpFrac * 4.5 + towerGuarded + ccDiscount + focusDiscount;
      if (score < bestScore) {
        bestScore = score;
        best = candidate;
      }
    }
    return best;
  }
  private tacticalEngageHero(sim: Simulation, hero: HeroEntity, target: HeroEntity, tick: number, towerThreat: TowerThreat): SimCommand[] {
    const commands: SimCommand[] = [];
    const tuning = sim.catalog.difficulty[this.difficulty];
    const dist = distance(hero.position, target.position);
    const heroHpRatio = this.effectiveHpRatio(hero, tick);
    const targetHpRatio = (target.hp + this.activeShield(target, tick) * 0.6) / target.stats.maxHp;
    const cc = this.controlState(target, tick);
    const isTargetImmobilized = cc.stunned || (target.cast !== null && target.cast.remainingTicks >= 4);
    const isTargetControlled = isTargetImmobilized || cc.slowed;
    const diveTarget = this.findDiveExecuteTarget(sim, hero, tick);
    const isDiveExecute = diveTarget?.id === target.id;
    const isBurstKill = target.hp + this.activeShield(target, tick) <= this.estimateImmediateBurst(sim, hero, target, tick) * 1.05;
    if (!isDiveExecute && towerThreat.mustExit) { return this.tacticalRetreat(sim, hero, tick, towerThreat); }
    const imminentArea = this.findThreateningDelayedArea(sim, hero, tick);
    const usable = ABILITY_SLOTS.map((slot) => this.ability(sim, hero, slot)).filter((a): a is AbilityDefinition => a !== null && this.canUse(hero, a));
    let cast: SimCommand | null = null;
    let blockedNonPiercingProjectile = false;
    // 1. Shield / Shielded-Dash Combat Activation
    for (const ability of usable) {
      const hasShield = this.hasEffect(ability, 'shield');
      if (!hasShield)
        continue;
      if (ability.targetType === 'self' && hero.shield <= 10) {
        const isMelee = hero.stats.attackRange < 3.5;
        const inTradeWindow = isMelee
          ? dist <= Math.max(8.2, target.stats.attackRange + 1.4) &&
            (!this.wouldEngageTriggerEnemyTower(sim, hero, target) || isDiveExecute)
          : dist <= Math.max(hero.stats.attackRange + 2.0, target.stats.attackRange + 1.4);
        const incomingThreat = (isMelee &&
          ((this.hasEffect(ability, 'speed') && dist > hero.stats.attackRange + 0.45) ||
            dist <= hero.stats.attackRange + target.radius + 0.85)) ||
          heroHpRatio < 0.88 ||
          target.cast !== null || target.basicAttack?.targetId === hero.id || imminentArea !== null;
        if (inTradeWindow && incomingThreat) {
          cast = {
            type: 'cast',
            heroId: hero.id,
            slot: ability.slot,
            targetId: null,
            direction: null,
            point: null,
          };
          break;
        }
      }
      else if (ability.delivery === 'dash' && ability.targetType === 'direction') {
        const wantGapClose = dist > hero.stats.attackRange + 0.8 &&
          dist <= ability.maxDistance + Math.max(hero.stats.attackRange + 0.6, 8.8) &&
          (heroHpRatio >= 0.45 || (targetHpRatio < 0.28 && heroHpRatio >= targetHpRatio + 0.1));
        const wantCombatShield = hero.shield <= 10 &&
          dist <= hero.stats.attackRange + 1.5 &&
          (heroHpRatio < 0.86 ||
            target.cast !== null ||
            target.basicAttack?.targetId === hero.id ||
            imminentArea !== null);
        if (wantGapClose || wantCombatShield) {
          const dashDir = this.computeTacticalDashDirection(sim, hero, target, ability, imminentArea);
          if (dashDir && this.rng.next() < Math.min(1, tuning.comboChance + 0.15)) {
            cast = {
              type: 'cast',
              heroId: hero.id,
              slot: ability.slot,
              targetId: null,
              direction: dashDir,
              point: null,
            };
            break;
          }
        }
      }
    }
    const allowOffensiveCast = this.rng.next() >= tuning.castSkipChance;
    // 1b. Melee Vanguard Offensive Engage Dash (e.g. Vaultbreaker E: dash + arrival AoE stun/damage)
    if (!cast &&
      allowOffensiveCast &&
      hero.stats.attackRange < 3.5 &&
      (!this.wouldEngageTriggerEnemyTower(sim, hero, target) || isDiveExecute)) {
      for (const ability of usable) {
        if (ability.delivery !== 'dash' ||
          ability.targetType !== 'direction' ||
          this.hasEffect(ability, 'shield') ||
          ability.radius <= 0 ||
          (!this.hasEffect(ability, 'stun') && !this.hasEffect(ability, 'damage'))) {
          continue;
        }
        const inEngageWindow = dist > hero.stats.attackRange + 0.5 &&
          dist <= ability.maxDistance + ability.radius * 0.65;
        const healthyToEngage = heroHpRatio >= 0.42 ||
          isBurstKill ||
          (targetHpRatio < 0.35 && heroHpRatio >= targetHpRatio);
        if (inEngageWindow && healthyToEngage) {
          const dashDir = this.computeMeleeEngageDashDirection(sim, hero, target, ability, tick, imminentArea);
          if (dashDir && this.rng.next() < Math.min(1, tuning.comboChance + 0.15)) {
            cast = {
              type: 'cast',
              heroId: hero.id,
              slot: ability.slot,
              targetId: null,
              direction: dashDir,
              point: null,
            };
            break;
          }
        }
      }
    }
    // 2. High-Priority Combo Follow-Up: DelayedArea when enemy is already Stunned or Slowed
    if (!cast && allowOffensiveCast && isTargetControlled) {
      for (const ability of usable) {
        if (ability.delivery !== 'delayedArea' || dist > ability.range + 0.15)
          continue;
        if (targetHpRatio <= 0.92 || isBurstKill || heroHpRatio < 0.65) {
          const boostedCombo = Math.min(1, tuning.comboChance + 0.23);
          if (this.rng.next() < boostedCombo) {
            cast = this.tacticalCastAtPoint(sim, hero, ability, target, tick);
            if (cast)
              break;
          }
        }
      }
    }
    // 3. High-Priority Combo Follow-Up: Directional Projectile when enemy is Stunned or Slowed
    if (!cast && allowOffensiveCast && isTargetControlled) {
      for (const ability of usable) {
        if (ability.delivery !== 'projectile' || ability.targetType !== 'direction')
          continue;
        const aim = this.tacticalAimProjectile(sim, hero, target, ability, tick);
        if (!aim)
          continue;
        if (this.isPiercing(ability) || aim.blockingMinions === 0) {
          const boostedCombo = Math.min(1, tuning.comboChance + 0.22);
          if (this.rng.next() < boostedCombo) {
            cast = {
              type: 'cast',
              heroId: hero.id,
              slot: ability.slot,
              targetId: null,
              direction: aim.direction,
              point: null,
            };
            break;
          }
        }
        else { blockedNonPiercingProjectile = true; }
      }
    }
    // 4. Setup Control / Zone Skills
    if (!cast && allowOffensiveCast) {
      const setupZones = usable.filter((a) => a.delivery === 'zone' &&
        dist <= a.range + 0.15 &&
        !this.hasOwnZoneNear(sim, hero, target.position));
      for (const ability of setupZones) {
        const comboThreshold = blockedNonPiercingProjectile
          ? Math.min(1, tuning.comboChance + 0.2)
          : Math.min(1, tuning.comboChance + 0.1);
        if (this.rng.next() < comboThreshold) {
          cast = this.tacticalCastAtPoint(sim, hero, ability, target, tick);
          if (cast)
            break;
        }
      }
    }
    // 5. Targeted Unit Skills & Directional Projectiles (Piercing 2-for-1 vs Non-Piercing Occlusion Check)
    if (!cast && allowOffensiveCast) {
      for (const ability of usable) {
        if (ability.targetType === 'enemyUnit' && ability.delivery === 'unit') {
          cast = this.castAtUnit(hero, ability, target);
          if (cast)
            break;
        }
        else if (ability.delivery === 'projectile' && ability.targetType === 'direction') {
          const aim = this.tacticalAimProjectile(sim, hero, target, ability, tick);
          if (!aim)
            continue;
          if (this.isPiercing(ability)) {
            const pierceCombo = aim.collateralMinions > 0
              ? Math.min(1, tuning.comboChance + 0.2)
              : tuning.comboChance;
            if (this.rng.next() < pierceCombo) {
              cast = {
                type: 'cast',
                heroId: hero.id,
                slot: ability.slot,
                targetId: null,
                direction: aim.direction,
                point: null,
              };
              break;
            }
          }
          else if (aim.blockingMinions === 0) {
            if (this.rng.next() < tuning.comboChance) {
              cast = {
                type: 'cast',
                heroId: hero.id,
                slot: ability.slot,
                targetId: null,
                direction: aim.direction,
                point: null,
              };
              break;
            }
          }
          else {
            blockedNonPiercingProjectile = true;
            const fallbackZone = usable.find((a) => a.delivery === 'zone' &&
              dist <= a.range + 0.15 &&
              !this.hasOwnZoneNear(sim, hero, target.position));
            if (fallbackZone) {
              cast = this.tacticalCastAtPoint(sim, hero, fallbackZone, target, tick);
              if (cast)
                break;
            }
          }
        }
      }
    }
    // 6. Uncontrolled DelayedArea Fallback (only hold for setup CC if that setup CC is actually in range!)
    if (!cast && allowOffensiveCast) {
      const hasInRangeSetupCc = usable.some((a) => a.delivery !== 'delayedArea' &&
        dist <= Math.max(a.range, a.maxDistance) &&
        (this.hasEffect(a, 'slow') || this.hasEffect(a, 'stun')) &&
        (a.delivery !== 'projectile' || this.isPiercing(a) || !blockedNonPiercingProjectile));
      if (!hasInRangeSetupCc) {
        for (const ability of usable) {
          if (ability.delivery !== 'delayedArea' || dist > ability.range)
            continue;
          const closeGuaranteed = dist <= Math.max(2.6, ability.radius * 1.05);
          if (isBurstKill || targetHpRatio < 0.4 || closeGuaranteed) {
            if (this.rng.next() < tuning.comboChance) {
              cast = this.tacticalCastAtPoint(sim, hero, ability, target, tick);
              if (cast)
                break;
            }
          }
        }
      }
    }
    // 7. Pure Dash (no shield): dodge imminent delayedArea, kite critical close danger, or gap-close lethal execute
    if (!cast) {
      for (const ability of usable) {
        if (ability.delivery !== 'dash' || ability.targetType !== 'direction' || this.hasEffect(ability, 'shield')) {
          continue;
        }
        const shouldDodge = imminentArea !== null;
        const shouldKiteBack = dist < 2.4 && heroHpRatio < 0.48 && heroHpRatio < targetHpRatio - 0.1;
        const isMeleeEngageDash = hero.stats.attackRange < 3.5 &&
          ability.radius > 0 &&
          (this.hasEffect(ability, 'stun') || this.hasEffect(ability, 'damage'));
        const shouldChaseKill = isMeleeEngageDash
          ? (!this.wouldEngageTriggerEnemyTower(sim, hero, target) || isDiveExecute) &&
            dist > hero.stats.attackRange + 0.5 &&
            dist <= ability.maxDistance + ability.radius * 0.65 &&
            (heroHpRatio >= 0.42 || isBurstKill || (targetHpRatio < 0.35 && heroHpRatio >= targetHpRatio))
          : (isBurstKill || (targetHpRatio < 0.28 && heroHpRatio >= targetHpRatio + 0.12)) &&
            dist > hero.stats.attackRange + 0.6 && dist <= ability.maxDistance + hero.stats.attackRange * 0.9;
        if (shouldDodge || shouldKiteBack || (shouldChaseKill && allowOffensiveCast)) {
          const dashDir = shouldDodge || shouldKiteBack
            ? this.computeEscapeDashDirection(sim, hero, target, ability, imminentArea)
            : isMeleeEngageDash
              ? this.computeMeleeEngageDashDirection(sim, hero, target, ability, tick, imminentArea)
              : this.computeTacticalDashDirection(sim, hero, target, ability, null, false);
          if (dashDir && (shouldDodge || shouldKiteBack || this.rng.next() < tuning.comboChance)) {
            cast = {
              type: 'cast',
              heroId: hero.id,
              slot: ability.slot,
              targetId: null,
              direction: dashDir,
              point: null,
            };
            break;
          }
        }
      }
    }
    if (cast) {
      commands.push(cast);
      const castAbility = cast.type === 'cast' ? this.ability(sim, hero, cast.slot) : null;
      if (castAbility && (castAbility.castTime > 0 || this.hasEffect(castAbility, 'damage'))) { return commands; }
    }
    if (imminentArea && !isBurstKill) {
      const dodgePoint = this.computeAreaDodgePoint(sim, hero, imminentArea);
      if (dodgePoint) {
        this.pushValidMove(sim, hero, dodgePoint, commands);
        if (commands.length > 0)
          return commands;
      }
    }
    // Ranged Spacing / Kiting & Lateral Flank Micro-Positioning during attackCooldown recovery
    if (hero.stats.attackRange >= 3.5 && hero.attackCooldown > 0 && !hero.basicAttack) {
      const nearestMinion = this.enemyMinions(sim, 4)[0] ?? null;
      const outrangedByTarget = target.stats.attackRange > hero.stats.attackRange + 0.2;
      const tooCloseToHero = dist < hero.stats.attackRange * (outrangedByTarget ? 0.62 : 0.74);
      const insideMinionPack = nearestMinion !== null && distance(hero.position, nearestMinion.position) < 2.05;
      const hasKiteBudget = hero.attackCooldown >= Math.max(5, tuning.decisionTicks + 1);
      if (((tooCloseToHero || insideMinionPack) && hero.attackCooldown >= 4) ||
        (blockedNonPiercingProjectile && hasKiteBudget) ||
        (hasKiteBudget && dist <= hero.stats.attackRange + 0.4)) {
        const kitePoint = this.computeSpacingPoint(sim, hero, target, blockedNonPiercingProjectile, isBurstKill || targetHpRatio < heroHpRatio - 0.12 || outrangedByTarget);
        if (kitePoint && distance(hero.position, kitePoint) > 0.35) {
          this.pushValidMove(sim, hero, kitePoint, commands);
          if (commands.length > 0)
            return commands;
        }
      }
    }
    if (!isDiveExecute && this.wouldEngageTriggerEnemyTower(sim, hero, target)) {
      const enemyTower = this.nearestEnemyAttackingTower(sim, target.position);
      if (enemyTower) {
        const standoff = this.towerStandoffPoint(enemyTower, hero);
        this.pushValidMove(sim, hero, standoff, commands);
        if (commands.length > 0)
          return commands;
      }
    }
    if (dist <= 17) { commands.push({ type: 'attack', heroId: hero.id, targetId: target.id }); }
    else { this.pushValidMove(sim, hero, target.position, commands); }
    return commands;
  }
  private tacticalFarm(sim: Simulation, hero: HeroEntity, tick: number, towerThreat: TowerThreat): SimCommand[] {
    if (towerThreat.mustExit) { return this.tacticalRetreat(sim, hero, tick, towerThreat); }
    const minions = this.safeFarmMinions(sim, hero);
    if (minions.length === 0) { return this.tacticalAdvance(sim, hero); }
    const commands: SimCommand[] = [];
    const reserve = this.manaReserve(sim, hero);
    const readyEnemyHeroes = this.enemyHeroes(sim, 14).filter((e) => this.isReactionReady(e.id, tick));
    const uncontestedShove = this.enemyHeroes(sim, 15).length === 0;
    // 1. Prioritize 1-hit executable last-hit minions (minion.hp <= effectiveBasicDamage * 1.15)
    const lastHittable = minions
      .filter((m) => this.isLastHittable(hero, m))
      .sort((a, b) => {
      if (sim.config.heroesPerTeam > 1) {
        const allies = this.alliedHeroes(sim, hero, 10);
        const aClaimed = allies.some((al) => al.basicAttack?.targetId === a.id) ? 1 : 0;
        const bClaimed = allies.some((al) => al.basicAttack?.targetId === b.id) ? 1 : 0;
        if (aClaimed !== bClaimed) return aClaimed - bClaimed;
      }
      const aInRange = distance(hero.position, a.position) <= hero.stats.attackRange + a.radius + 1.0 ? 0 : 1;
      const bInRange = distance(hero.position, b.position) <= hero.stats.attackRange + b.radius + 1.0 ? 0 : 1;
      if (aInRange !== bInRange)
        return aInRange - bInRange;
      const bountyA = sim.catalog.minions[a.minionKind].bountyGold;
      const bountyB = sim.catalog.minions[b.minionKind].bountyGold;
      if (bountyA !== bountyB)
        return bountyB - bountyA;
      return a.hp - b.hp;
    });
    if (lastHittable.length > 0) {
      const lhTarget = lastHittable[0]!;
      if (hero.attackCooldown > 10 && !hero.basicAttack) {
        for (const slot of ['Q'] as const) {
          const ability = this.ability(sim, hero, slot);
          if (!ability || !this.canUse(hero, ability))
            continue;
          if (hero.mana - ability.manaCost < reserve)
            continue;
          if (lhTarget.hp > this.estimateAbilityDamage(hero, ability, lhTarget) * 0.98)
            continue;
          if (ability.targetType === 'enemyUnit') {
            const cast = this.castAtUnit(hero, ability, lhTarget);
            if (cast)
              commands.push(cast);
          }
          else if (ability.delivery === 'projectile' && ability.targetType === 'direction') {
            const aim = this.tacticalAimProjectile(sim, hero, lhTarget, ability, tick);
            if (aim && (this.isPiercing(ability) || aim.blockingMinions === 0)) {
              commands.push({
                type: 'cast',
                heroId: hero.id,
                slot,
                targetId: null,
                direction: aim.direction,
                point: null,
              });
            }
          }
        }
        if (commands.length > 0)
          return commands;
      }
      if (hero.stats.attackRange >= 3.5 && hero.attackCooldown > Math.max(6, this.tuning.decisionTicks) && !hero.basicAttack) {
        const spacePoint = this.computeFarmSpacingPoint(sim, hero, lhTarget);
        if (spacePoint && distance(hero.position, spacePoint) > 0.45) {
          this.pushValidMove(sim, hero, spacePoint, commands);
          if (commands.length > 0)
            return commands;
        }
      }
      commands.push({ type: 'attack', heroId: hero.id, targetId: lhTarget.id });
      return commands;
    }
    // 2. Piercing projectile two-birds-with-one-stone: hit enemy hero AND enemy minion wave simultaneously!
    if (readyEnemyHeroes.length > 0 && this.rng.next() >= this.tuning.castSkipChance) {
      const enemyHero = readyEnemyHeroes[0]!;
      for (const slot of ABILITY_SLOTS) {
        const ability = this.ability(sim, hero, slot);
        if (!ability || !this.canUse(hero, ability) || !this.isPiercing(ability))
          continue;
        if (ability.delivery !== 'projectile' || ability.targetType !== 'direction')
          continue;
        if (hero.mana - ability.manaCost < reserve)
          continue;
        const aim = this.tacticalAimProjectile(sim, hero, enemyHero, ability, tick);
        if (aim && aim.collateralMinions >= 1) {
          commands.push({
            type: 'cast',
            heroId: hero.id,
            slot,
            targetId: null,
            direction: aim.direction,
            point: null,
          });
          if (ability.castTime > 0)
            return commands;
          break;
        }
      }
    }
    const target = [...minions].sort((a, b) => {
      const hpDiff = a.hp - b.hp;
      if (Math.abs(hpDiff) > 15)
        return hpDiff;
      return distance(hero.position, a.position) - distance(hero.position, b.position);
    })[0]!;
    // 3. Disciplined Waveclear Spells: NEVER waste mana on a single healthy minion, and ALWAYS keep manaReserve!
    if (commands.length === 0 && this.rng.next() >= this.tuning.castSkipChance) {
      for (const slot of ABILITY_SLOTS) {
        const ability = this.ability(sim, hero, slot);
        if (!ability || !this.canUse(hero, ability) || slot === 'R')
          continue;
        if (hero.mana - ability.manaCost < reserve)
          continue;
        if (ability.delivery === 'zone') {
          const clusterCount = minions.filter((m) => distance(m.position, target.position) <= Math.max(3.0, ability.radius + 0.3) &&
            m.hp > this.effectiveBasicDamage(hero, m) * 1.15).length;
          const minCluster = uncontestedShove || sim.timeSeconds >= 300 || hero.mana / hero.stats.maxMana > 0.62
            ? 2
            : 3;
          if (clusterCount >= minCluster && !this.hasOwnZoneNear(sim, hero, target.position)) {
            const cast = this.tacticalCastAtPoint(sim, hero, ability, target, tick);
            if (cast) {
              commands.push(cast);
              if (ability.castTime > 0)
                return commands;
              break;
            }
          }
        }
        else if (ability.delivery === 'projectile' && ability.targetType === 'direction') {
          if (this.isPiercing(ability)) {
            const aim = this.tacticalAimProjectile(sim, hero, target, ability, tick);
            if (aim && aim.collateralMinions >= 2) {
              commands.push({
                type: 'cast',
                heroId: hero.id,
                slot,
                targetId: null,
                direction: aim.direction,
                point: null,
              });
              if (ability.castTime > 0)
                return commands;
              break;
            }
          }
          else if (minions.length >= 2 &&
            (uncontestedShove || sim.timeSeconds >= 360) &&
            hero.mana - ability.manaCost >= reserve + 45 &&
            (target.minionKind === 'siege' || minions.length >= 3)) {
            // Fast-shove multi-minion waves / tanky siege rams when uncontested or late-game with high surplus mana (never on a single minion!)
            const aim = this.tacticalAimProjectile(sim, hero, target, ability, tick);
            if (aim) {
              commands.push({
                type: 'cast',
                heroId: hero.id,
                slot,
                targetId: null,
                direction: aim.direction,
                point: null,
              });
              if (ability.castTime > 0)
                return commands;
              break;
            }
          }
        }
      }
    }
    // 4. Ranged spacing between auto-attacks while farming
    if (hero.stats.attackRange >= 3.5 && hero.attackCooldown > Math.max(5, this.tuning.decisionTicks) && !hero.basicAttack) {
      const spacePoint = this.computeFarmSpacingPoint(sim, hero, target);
      if (spacePoint && distance(hero.position, spacePoint) > 0.4) {
        this.pushValidMove(sim, hero, spacePoint, commands);
        if (commands.length > 0)
          return commands;
      }
    }
    commands.push({ type: 'attack', heroId: hero.id, targetId: target.id });
    return commands;
  }
  private tacticalPush(sim: Simulation, hero: HeroEntity, tick: number, towerThreat: TowerThreat): SimCommand[] {
    if (towerThreat.mustExit) { return this.tacticalRetreat(sim, hero, tick, towerThreat); }
    const structure = this.nextEnemyStructure(sim);
    if (!structure) { return this.tacticalAdvance(sim, hero); }
    const guardTower = this.guardingEnemyTower(sim, structure);
    const towerMinions = guardTower ? this.alliedMinionsInTower(sim, guardTower).length : 0;
    const danger = this.enemyHeroes(sim, 12);
    const canFinishLow = structure.hp <= this.effectiveBasicDamage(hero, structure) * 3.0 &&
      this.effectiveHpRatio(hero, tick) > 0.42 && danger.length === 0;
    if (guardTower && towerMinions <= 1 && !canFinishLow) {
      const standoff = this.towerStandoffPoint(guardTower, hero);
      const commands: SimCommand[] = [];
      this.pushValidMove(sim, hero, standoff, commands);
      return commands.length > 0 ? commands : this.tacticalAdvance(sim, hero);
    }
    const freeLastHit = this.safeFarmMinions(sim, hero).find((m) => this.isLastHittable(hero, m) &&
      distance(hero.position, m.position) <= hero.stats.attackRange + m.radius + 0.3);
    if (freeLastHit && (!hero.basicAttack || hero.basicAttack.targetId === freeLastHit.id)) {
      return [{ type: 'attack', heroId: hero.id, targetId: freeLastHit.id }];
    }
    const commands: SimCommand[] = [];
    if (hero.stats.attackRange >= 3.5 && hero.attackCooldown > Math.max(6, this.tuning.decisionTicks) && !hero.basicAttack) {
      const homeDir = this.team === 0 ? -1 : 1;
      const desiredX = structure.position.x + homeDir * (hero.stats.attackRange + structure.radius - 0.35);
      const tooDeep = this.team === 0 ? hero.position.x > desiredX + 0.6 : hero.position.x < desiredX - 0.6;
      if (tooDeep) {
        this.pushValidMove(sim, hero, { x: desiredX, z: clamp(hero.position.z, -2.2, 2.2) }, commands);
        if (commands.length > 0)
          return commands;
      }
    }
    commands.push({ type: 'attack', heroId: hero.id, targetId: structure.id });
    return commands;
  }
  private tacticalDefend(sim: Simulation, hero: HeroEntity, tick: number, towerThreat: TowerThreat): SimCommand[] {
    const threat = this.threatenedOwnStructure(sim);
    const center = threat?.position ?? this.ownBase(sim)?.position ?? hero.position;
    const enemies = sim.state.entities.filter((entity): entity is Entity => entity.alive &&
      entity.team !== this.team &&
      entity.kind !== 'structure' &&
      distance(entity.position, center) <= 15);
    if (enemies.length === 0) { return this.tacticalAdvance(sim, hero); }
    const heroEnemies = enemies.filter((e): e is HeroEntity => e.kind === 'hero' && this.isReactionReady(e.id, tick));
    if (heroEnemies.length > 0) {
      const targetHero = this.selectBestHeroTarget(sim, hero, heroEnemies, tick);
      if (targetHero) { return this.tacticalEngageHero(sim, hero, targetHero, tick, towerThreat); }
    }
    const minionEnemies = enemies.filter((e): e is MinionEntity => e.kind === 'minion');
    const target = [...minionEnemies].sort((a, b) => {
      const aLh = this.isLastHittable(hero, a) ? 0 : 1;
      const bLh = this.isLastHittable(hero, b) ? 0 : 1;
      if (aLh !== bLh)
        return aLh - bLh;
      return distance(a.position, hero.position) - distance(b.position, hero.position);
    })[0];
    if (!target) { return this.tacticalAdvance(sim, hero); }
    const commands: SimCommand[] = [];
    const reserve = this.manaReserve(sim, hero);
    if (minionEnemies.length >= 3) {
      for (const slot of ABILITY_SLOTS) {
        const ability = this.ability(sim, hero, slot);
        if (!ability || !this.canUse(hero, ability) || slot === 'R')
          continue;
        if (ability.delivery !== 'zone' || hero.mana - ability.manaCost < reserve)
          continue;
        if (distance(hero.position, target.position) <= ability.range &&
          !this.hasOwnZoneNear(sim, hero, target.position)) {
          const cast = this.tacticalCastAtPoint(sim, hero, ability, target, tick);
          if (cast) {
            commands.push(cast);
            if (ability.castTime > 0)
              return commands;
            break;
          }
        }
      }
    }
    commands.push({ type: 'attack', heroId: hero.id, targetId: target.id });
    return commands;
  }
  private tacticalAdvance(sim: Simulation, hero: HeroEntity): SimCommand[] {
    const allAlliedMinions = this.allOwnMinions(sim);
    const nextStructure = this.nextEnemyStructure(sim);
    const commands: SimCommand[] = [];
    if (allAlliedMinions.length > 0) {
      const front = [...allAlliedMinions].sort((a, b) => this.team === 0 ? b.position.x - a.position.x : a.position.x - b.position.x)[0];
      if (front) {
        const form = this.formationOffset(sim, hero);
        let behind = add(front.position, {
          x: (this.team === 0 ? -2.8 : 2.8) + form.dx,
          z: clamp(-front.position.z * 0.15 + form.dz, -3.2, 3.2),
        });
        const guardTower = this.nearestEnemyAttackingTower(sim, behind);
        if (guardTower &&
          distance(guardTower.position, behind) <= guardTower.attackRange + hero.radius + 0.6 &&
          this.alliedMinionsInTower(sim, guardTower).length <= 1) {
          behind = this.towerStandoffPoint(guardTower, hero, sim);
        }
        this.pushValidMove(sim, hero, behind, commands);
        if (commands.length > 0)
          return commands;
      }
    }
    const rally = this.tacticalRallyPoint(sim, hero, nextStructure);
    this.pushValidMove(sim, hero, rally, commands);
    return commands;
  }
  private allOwnMinions(sim: Simulation): MinionEntity[] {
    return sim.state.entities.filter((entity): entity is MinionEntity => entity.kind === 'minion' && entity.alive && entity.team === this.team);
  }
  private frontOwnStructure(sim: Simulation): StructureEntity | null {
    const order = this.team === 0
      ? ['blue-outer-tower', 'blue-inner-tower', 'blue-barracks', 'blue-base']
      : ['red-outer-tower', 'red-inner-tower', 'red-barracks', 'red-base'];
    for (const id of order) {
      const found = sim.state.entities.find((e): e is StructureEntity => e.kind === 'structure' && e.definitionId === id && e.alive);
      if (found)
        return found;
    }
    return null;
  }
  private tacticalRallyPoint(sim: Simulation, hero: HeroEntity, nextStructure: StructureEntity | null): Vec2 {
    const ownFront = this.frontOwnStructure(sim);
    const enemyAnchorX = nextStructure ? nextStructure.position.x : this.team === 0 ? 28 : -28;
    const ownAnchorX = ownFront ? ownFront.position.x : this.team === 0 ? -90 : 90;
    const form = this.formationOffset(sim, hero);
    const midX = clamp((ownAnchorX + enemyAnchorX) * 0.5, -65, 65);
    let goal: Vec2 = {
      x: (this.team === 0 ? Math.min(midX, enemyAnchorX - 13) : Math.max(midX, enemyAnchorX + 13)) + form.dx,
      z: form.dz,
    };
    const guardTower = nextStructure ? this.guardingEnemyTower(sim, nextStructure) : null;
    if (guardTower) {
      const standoff = this.towerStandoffPoint(guardTower, hero, sim);
      const rallyZ = sim.config.heroesPerTeam > 1 ? standoff.z : 0;
      goal =
        this.team === 0
          ? { x: Math.min(goal.x, standoff.x), z: rallyZ }
          : { x: Math.max(goal.x, standoff.x), z: rallyZ };
    }
    return this.clampLaneWalkable(sim, goal);
  }
  // ===========================================================================
  // Tactical Helpers: Tower Aggro, Last-Hit, Mana Reserve, Occlusion & Spacing
  // ===========================================================================
  private analyzeTowerThreat(sim: Simulation, hero: HeroEntity, tick: number): TowerThreat {
    let threatTower: StructureEntity | null = null;
    let inRange = false;
    let nearBorder = false;
    let lockedOnHero = false;
    let alliedMinionsInTowerRange = 0;
    for (const entity of sim.state.entities) {
      if (entity.kind !== 'structure' || !entity.alive || entity.team === this.team || entity.attackRange <= 0) {
        continue;
      }
      const reach = entity.attackRange + hero.radius;
      const dist = distance(entity.position, hero.position);
      if (dist > reach + 1.5)
        continue;
      const minions = this.alliedMinionsInTower(sim, entity).length;
      const isLocked = (entity.targetId === hero.id ||
        entity.aggroHeroId === hero.id ||
        entity.basicAttack?.targetId === hero.id) &&
        dist <= reach + 0.85;
      const isInside = dist <= reach + 0.15;
      const isNear = dist <= reach + 1.35;
      if (isLocked || isInside || !threatTower) {
        threatTower = entity;
        inRange = inRange || isInside;
        nearBorder = nearBorder || isNear;
        lockedOnHero = lockedOnHero || isLocked;
        alliedMinionsInTowerRange = minions;
        if (isLocked)
          break;
      }
    }
    const diveTarget = lockedOnHero || (inRange && alliedMinionsInTowerRange <= 1)
      ? this.findDiveExecuteTarget(sim, hero, tick)
      : null;
    const mustExit = (lockedOnHero || (inRange && alliedMinionsInTowerRange <= 1)) && diveTarget === null;
    return { tower: threatTower, inRange, nearBorder, lockedOnHero, alliedMinionsInTowerRange, mustExit };
  }
  private alliedMinionsInTower(sim: Simulation, tower: StructureEntity): MinionEntity[] {
    return sim.state.entities.filter((entity): entity is MinionEntity => entity.kind === 'minion' &&
      entity.alive &&
      entity.team === this.team &&
      distance(tower.position, entity.position) <= tower.attackRange + entity.radius);
  }
  private nearestEnemyAttackingTower(sim: Simulation, point: Vec2): StructureEntity | null {
    let best: StructureEntity | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const entity of sim.state.entities) {
      if (entity.kind !== 'structure' || !entity.alive || entity.team === this.team || entity.attackRange <= 0) {
        continue;
      }
      const d = distance(entity.position, point);
      if (d < bestDist) {
        bestDist = d;
        best = entity;
      }
    }
    return best;
  }
  private guardingEnemyTower(sim: Simulation, structure: StructureEntity): StructureEntity | null {
    if (structure.attackRange > 0 && structure.alive) { return structure; }
    for (const entity of sim.state.entities) {
      if (entity.kind === 'structure' &&
        entity.alive &&
        entity.team !== this.team &&
        entity.attackRange > 0 &&
        distance(entity.position, structure.position) <= entity.attackRange + 5.5) { return entity; }
    }
    return null;
  }
  private isPointInUnsafeEnemyTower(sim: Simulation, hero: HeroEntity, point: Vec2): boolean {
    for (const entity of sim.state.entities) {
      if (entity.kind !== 'structure' || !entity.alive || entity.team === this.team || entity.attackRange <= 0) {
        continue;
      }
      if (distance(entity.position, point) <= entity.attackRange + hero.radius + 0.35 &&
        this.alliedMinionsInTower(sim, entity).length <= 1) { return true; }
    }
    return false;
  }
  private wouldEngageTriggerEnemyTower(sim: Simulation, hero: HeroEntity, target: HeroEntity): boolean {
    for (const entity of sim.state.entities) {
      if (entity.kind !== 'structure' || !entity.alive || entity.team === this.team || entity.attackRange <= 0) {
        continue;
      }
      const victimNearTower = distance(entity.position, target.position) <= entity.attackRange + 2.5;
      const attackerMustEnterTower = distance(entity.position, target.position) - (hero.stats.attackRange + target.radius) <=
        entity.attackRange + hero.radius + 0.25;
      if ((victimNearTower && attackerMustEnterTower) ||
        (distance(entity.position, target.position) <= entity.attackRange &&
          this.alliedMinionsInTower(sim, entity).length <= 1 &&
          attackerMustEnterTower)) { return true; }
    }
    return false;
  }
  private alliedHeroes(sim: Simulation, self: HeroEntity, maxDist: number): HeroEntity[] {
    return sim.state.entities.filter((e): e is HeroEntity => e.kind === 'hero' && e.alive && e.team === this.team && e.id !== self.id && distance(e.position, self.position) <= maxDist);
  }
  private formationOffset(sim: Simulation, hero: HeroEntity): { dx: number; dz: number } {
    if (sim.config.heroesPerTeam <= 1) return { dx: 0, dz: 0 };
    const forwardSign = this.team === 0 ? 1 : -1;
    if (sim.config.heroesPerTeam > 3) {
      const slotMod = hero.slotIndex % 5;
      const laneBands = [0, -1.45, 1.45, -2.9, 2.9] as const;
      const dz = laneBands[slotMod]! * forwardSign;
      const baseDx = (hero.stats.attackRange < 3.5 ? 1.05 : -0.65) * forwardSign;
      const staggerDx = slotMod >= 3 ? -0.45 * forwardSign : 0;
      return { dx: baseDx + staggerDx, dz };
    }
    const dx = (hero.stats.attackRange < 3.5 ? 0.85 : -0.55) * forwardSign;
    const slotMod = hero.slotIndex % 3;
    const dz = slotMod === 0 ? 0 : slotMod === 1 ? (this.team === 0 ? -2.1 : 2.1) : (this.team === 0 ? 2.1 : -2.1);
    return { dx, dz };
  }
  private towerStandoffPoint(tower: StructureEntity, hero: HeroEntity, sim?: Simulation): Vec2 {
    const homeDir = this.team === 0 ? -1 : 1;
    const safeOffset = tower.attackRange + hero.radius + 1.8;
    const formZ = sim && sim.config.heroesPerTeam > 1 ? this.formationOffset(sim, hero).dz : clamp(hero.position.z * 0.5, -2.4, 2.4);
    return { x: tower.position.x + homeDir * safeOffset, z: clamp(formZ, -2.8, 2.8) };
  }
  private computeRetreatGoal(sim: Simulation, hero: HeroEntity, towerThreat: TowerThreat): Vec2 {
    if (towerThreat.tower && this.enemyHeroes(sim, 11).length === 0) {
      return this.towerStandoffPoint(towerThreat.tower, hero);
    }
    const ownMinions = this.ownMinions(sim, 30);
    if (this.enemyHeroes(sim, 13).length === 0 && ownMinions.length > 0) {
      const front = [...ownMinions].sort((a, b) => this.team === 0 ? b.position.x - a.position.x : a.position.x - b.position.x)[0];
      if (front) { return add(front.position, { x: this.team === 0 ? -4.5 : 4.5, z: 0 }); }
    }
    const ownStructure = this.frontOwnStructure(sim);
    if (ownStructure && ownStructure.structureKind !== 'base') {
      const structSafe = add(ownStructure.position, { x: this.team === 0 ? -3.5 : 3.5, z: 0 });
      const beyondOwnStruct = this.team === 0 ? hero.position.x > structSafe.x + 2 : hero.position.x < structSafe.x - 2;
      if (beyondOwnStruct) { return structSafe; }
    }
    const base = this.ownBase(sim);
    return base
      ? add(base.position, { x: hero.team === 0 ? 12 : -12, z: 0 })
      : { x: hero.team === 0 ? -90 : 90, z: 0 };
  }
  private findDiveExecuteTarget(sim: Simulation, hero: HeroEntity, tick: number): HeroEntity | null {
    const heroHpRatio = this.effectiveHpRatio(hero, tick);
    if (heroHpRatio < 0.54)
      return null;
    const reach = Math.max(hero.stats.attackRange + 1.5, 9.5);
    const candidates = this.enemyHeroes(sim, reach).filter((e) => this.isReactionReady(e.id, tick));
    for (const enemy of candidates) {
      const enemyHpFrac = enemy.hp / enemy.stats.maxHp;
      const effEnemyHp = enemy.hp + this.activeShield(enemy, tick);
      const burst = this.estimateImmediateBurst(sim, hero, enemy, tick);
      if (enemyHpFrac <= 0.22 && effEnemyHp <= burst * 0.95) { return enemy; }
    }
    return null;
  }
  private estimateImmediateBurst(sim: Simulation, hero: HeroEntity, target: HeroEntity, tick: number): number {
    let total = 0;
    const dist = distance(hero.position, target.position);
    let effectiveDist = dist;
    if (hero.stats.attackRange < 3.5) {
      for (const slot of ABILITY_SLOTS) {
        const dash = this.ability(sim, hero, slot);
        if (dash &&
          dash.delivery === 'dash' &&
          dash.radius > 0 &&
          hero.cooldowns[slot] <= 0 &&
          hero.mana >= dash.manaCost &&
          dist <= dash.maxDistance + dash.radius * 0.65 + target.radius) {
          effectiveDist = Math.min(effectiveDist, Math.abs(dist - dash.maxDistance));
        }
      }
    }
    if (effectiveDist <= hero.stats.attackRange + target.radius + 1.0 && hero.attackCooldown <= 8) {
      total += this.effectiveBasicDamage(hero, target);
    }
    let manaLeft = hero.mana;
    for (const slot of ABILITY_SLOTS) {
      const ability = this.ability(sim, hero, slot);
      if (!ability || hero.cooldowns[slot] > 0 || manaLeft < ability.manaCost)
        continue;
      const maxReach = hero.stats.attackRange < 3.5 && ability.delivery === 'dash' && ability.radius > 0
        ? ability.maxDistance + ability.radius * 0.65 + target.radius
        : Math.max(ability.range, ability.maxDistance) + target.radius;
      const checkDist = hero.stats.attackRange < 3.5 && ability.delivery !== 'dash' ? effectiveDist : dist;
      if (checkDist > maxReach)
        continue;
      if (ability.delivery === 'projectile' && ability.targetType === 'direction' && !this.isPiercing(ability)) {
        const aim = this.tacticalAimProjectile(sim, hero, target, ability, tick, false);
        if (!aim || aim.blockingMinions > 0)
          continue;
      }
      const dmg = this.estimateAbilityDamage(hero, ability, target);
      if (dmg > 0) {
        total += ability.delivery === 'zone' ? dmg * 2 : dmg;
        manaLeft -= ability.manaCost;
      }
    }
    return total;
  }
  private estimateAbilityDamage(hero: HeroEntity, ability: AbilityDefinition, target: Entity): number {
    let total = 0;
    for (const effect of ability.effects) {
      if (effect.type !== 'damage')
        continue;
      const raw = effect.amount +
        effect.perLevel * (hero.level - 1) +
        effect.attackRatio * hero.stats.attackDamage;
      const resist = effect.damageType === 'physical'
        ? target.armor
        : effect.damageType === 'magic'
          ? target.magicResist
          : 0;
      total += raw * (100 / (100 + Math.max(0, resist)));
    }
    return total;
  }
  private effectiveBasicDamage(hero: HeroEntity, target: Entity): number {
    return hero.stats.attackDamage * (100 / (100 + Math.max(0, target.armor)));
  }
  private isLastHittable(hero: HeroEntity, minion: MinionEntity): boolean {
    return minion.hp <= this.effectiveBasicDamage(hero, minion) * 1.15;
  }
  private safeFarmMinions(sim: Simulation, hero: HeroEntity): MinionEntity[] {
    const raw = this.enemyMinions(sim, 13);
    return raw.filter((minion) => {
      const homeDir = this.team === 0 ? -1 : 1;
      const standPoint = {
        x: minion.position.x + homeDir * Math.max(1.5, hero.stats.attackRange * 0.9),
        z: clamp(minion.position.z, -4.5, 4.5),
      };
      return !this.isPointInUnsafeEnemyTower(sim, hero, standPoint);
    });
  }
  private manaReserve(sim: Simulation, hero: HeroEntity): number {
    let survivalCost = 0;
    let controlCost = 0;
    const tickRate = sim.catalog.rules.tickRate;
    for (const slot of ABILITY_SLOTS) {
      const ability = this.ability(sim, hero, slot);
      if (!ability)
        continue;
      const isSurvival = ability.delivery === 'dash' || this.hasEffect(ability, 'shield') || this.hasEffect(ability, 'speed');
      const isControl = this.hasEffect(ability, 'stun') || this.hasEffect(ability, 'slow') || ability.delivery === 'delayedArea';
      if (isSurvival) { survivalCost = Math.max(survivalCost, ability.manaCost); }
      else if (isControl && hero.cooldowns[slot] <= 12 * tickRate) {
        controlCost = Math.max(controlCost, ability.manaCost);
      }
    }
    const combined = survivalCost + controlCost * 0.8;
    return Math.min(hero.stats.maxMana * 0.55, Math.max(combined, hero.stats.maxMana * 0.3));
  }
  private activeShield(hero: HeroEntity, tick: number): number {
    return hero.shield > 0 && hero.shieldExpiresTick > tick ? hero.shield : 0;
  }
  private effectiveHpRatio(hero: HeroEntity, tick: number): number {
    return (hero.hp + this.activeShield(hero, tick) * 0.75) / hero.stats.maxHp;
  }
  private controlState(target: HeroEntity | MinionEntity, tick: number): {
    stunned: boolean;
    slowed: boolean;
    slowPercent: number;
  } {
    let stunned = false;
    let slowPercent = 0;
    for (const status of target.statuses) {
      if (status.expiresTick <= tick)
        continue;
      if (status.kind === 'stun') { stunned = true; }
      else if (status.kind === 'slow') { slowPercent = Math.max(slowPercent, status.percent); }
    }
    return { stunned, slowed: slowPercent > 0, slowPercent };
  }
  private isStunnedActive(hero: HeroEntity, tick: number): boolean {
    return hero.statuses.some((status) => status.kind === 'stun' && status.expiresTick > tick);
  }
  private isPiercing(ability: AbilityDefinition): boolean {
    return Boolean((ability as TacticalAbility).pierce);
  }
  private hasEffect(ability: AbilityDefinition, type: CombatEffect['type']): boolean {
    return ability.effects.some((effect) => effect.type === type);
  }
  private tacticalAimProjectile(sim: Simulation, hero: HeroEntity, target: Entity, ability: AbilityDefinition, tick: number, applyAimError = true): ProjectileAimSolution | null {
    const maxDist = Math.max(ability.range, ability.maxDistance);
    const currentDist = distance(hero.position, target.position);
    if (currentDist > maxDist + target.radius) { return null; }
    const speed = Math.max(1, ability.projectileSpeed);
    const travel = Math.max(0.04, currentDist / speed + ability.castTime);
    const predicted = this.predictTactical(sim, target, travel, tick);
    if (distance(hero.position, predicted) > maxDist + target.radius) { return null; }
    const baseDir = this.safeDirection(hero.position, predicted, hero);
    const piercing = this.isPiercing(ability);
    const offsets = piercing
      ? [0, 0.08, -0.08, 0.15, -0.15]
      : [0, 0.1, -0.1, 0.18, -0.18];
    let bestDir = baseDir;
    let bestBlockers = Number.POSITIVE_INFINITY;
    let bestCollateral = -1;
    for (const angleOffset of offsets) {
      const candidateDir = angleOffset === 0 ? baseDir : rotate(baseDir, angleOffset);
      const start = add(hero.position, scale(candidateDir, hero.radius + 0.12));
      const fullEnd = add(start, scale(candidateDir, maxDist));
      const distToPredicted = distance(start, predicted);
      const targetStopEnd = this.difficulty === 'high' && angleOffset !== 0
        ? add(start, scale(candidateDir, Math.min(maxDist, distToPredicted)))
        : predicted;
      const targetCheckEnd = add(start, scale(candidateDir, Math.min(maxDist, distToPredicted + target.radius)));
      const hitCutoff = this.difficulty === 'high' && angleOffset !== 0
        ? Math.max(0.2, ability.width * 0.65)
        : Math.max(0.2, ability.width + target.radius * 0.65);
      if (angleOffset !== 0 &&
        distanceToSegment(predicted, start, targetCheckEnd) > hitCutoff) { continue; }
      const blockers = this.countLineBlockers(sim, hero, target, start, targetStopEnd, ability.width);
      const collateral = this.countCollateralMinions(sim, hero, target, start, fullEnd, ability.width);
      if (piercing) {
        if (collateral > bestCollateral) {
          bestCollateral = collateral;
          bestBlockers = blockers;
          bestDir = candidateDir;
        }
      }
      else if (blockers < bestBlockers) {
        bestBlockers = blockers;
        bestCollateral = collateral;
        bestDir = candidateDir;
        if (blockers === 0)
          break;
      }
    }
    const tuning = sim.catalog.difficulty[this.difficulty];
    const finalDir = applyAimError
      ? rotate(bestDir, (this.rng.next() * 2 - 1) * tuning.aimErrorRadians)
      : bestDir;
    return {
      direction: finalDir,
      predicted,
      blockingMinions: Number.isFinite(bestBlockers) ? bestBlockers : 0,
      collateralMinions: Math.max(0, bestCollateral),
    };
  }
  private countLineBlockers(sim: Simulation, hero: HeroEntity, target: Entity, from: Vec2, to: Vec2, width: number): number {
    let count = 0;
    const segLen = distance(from, to);
    if (segLen <= 0.05)
      return 0;
    for (const entity of sim.state.entities) {
      if (!entity.alive ||
        entity.team === hero.team ||
        entity.id === target.id ||
        (entity.kind === 'structure' && entity.invulnerable)) { continue; }
      const t = projectPointOnSegment(entity.position, from, to);
      if (t <= 0 || t >= 0.98)
        continue;
      if (distanceToSegment(entity.position, from, to) <= width + entity.radius + 0.04) { count += 1; }
    }
    return count;
  }
  private countCollateralMinions(sim: Simulation, hero: HeroEntity, target: Entity, from: Vec2, to: Vec2, width: number): number {
    let count = 0;
    for (const entity of sim.state.entities) {
      if (entity.kind !== 'minion' || !entity.alive || entity.team === hero.team || entity.id === target.id) {
        continue;
      }
      if (distanceToSegment(entity.position, from, to) <= width + entity.radius) { count += 1; }
    }
    return count;
  }
  private tacticalCastAtPoint(sim: Simulation, hero: HeroEntity, ability: AbilityDefinition, target: Entity, tick: number): SimCommand | null {
    const tuning = sim.catalog.difficulty[this.difficulty];
    const travel = Math.max(0.08, ability.delay + ability.castTime + 0.05);
    const predicted = this.predictTactical(sim, target, travel, tick);
    const dx = (this.rng.next() * 2 - 1) * tuning.aimErrorMeters;
    const dz = (this.rng.next() * 2 - 1) * tuning.aimErrorMeters;
    let point = add(predicted, { x: dx, z: dz });
    const maxRange = Math.max(0.5, ability.range - 0.15);
    if (distance(hero.position, point) > maxRange) {
      point = add(hero.position, scale(this.safeDirection(hero.position, point, hero), maxRange));
    }
    const clamped = this.clampToWorld(sim, point);
    const snapped = sim.navigation.closestPoint(clamped);
    const candidate = snapped ?? clamped;
    if (!isFiniteVec(candidate) || distance(hero.position, candidate) > ability.range + 0.05) { return null; }
    return {
      type: 'cast',
      heroId: hero.id,
      slot: ability.slot,
      targetId: null,
      direction: null,
      point: candidate,
    };
  }
  private predictTactical(sim: Simulation, target: Entity, seconds: number, tick: number): Vec2 {
    if (target.kind === 'structure' || this.difficulty === 'low') { return copyVec(target.position); }
    const tracked = this.tracked.get(target.id);
    if (!tracked) { return copyVec(target.position); }
    let effectiveSeconds = seconds;
    if (target.kind === 'hero' || target.kind === 'minion') {
      let stunRemaining = 0;
      for (const status of target.statuses) {
        if (status.kind === 'stun' && status.expiresTick > tick) {
          stunRemaining = Math.max(stunRemaining, (status.expiresTick - tick) / sim.catalog.rules.tickRate);
        }
      }
      if (target.kind === 'hero' && target.cast && target.cast.remainingTicks > 0) {
        stunRemaining = Math.max(stunRemaining, target.cast.remainingTicks / sim.catalog.rules.tickRate);
      }
      effectiveSeconds = Math.max(0, seconds - stunRemaining);
    }
    const leadScale = this.difficulty === 'high' ? 0.92 : 0.65;
    const raw = add(target.position, scale(tracked.velocity, effectiveSeconds * leadScale));
    return this.clampToWorld(sim, raw);
  }
  private computeSpacingPoint(sim: Simulation, hero: HeroEntity, target: HeroEntity, needLateralFlank: boolean, pressAdvantage: boolean): Vec2 | null {
    const desiredDist = hero.stats.attackRange * (pressAdvantage ? 0.82 : 0.9);
    const currentDist = distance(hero.position, target.position);
    const homeDir = this.team === 0 ? -1 : 1;
    const awayFromTarget = this.safeDirection(target.position, hero.position, hero);
    const radialDir = normalize({ x: awayFromTarget.x * 0.65 + homeDir * 0.55, z: awayFromTarget.z * 0.4 });
    const radialShift = currentDist < desiredDist - 0.35
      ? clamp(desiredDist - currentDist + 0.9, 1.0, 2.5)
      : currentDist > hero.stats.attackRange - 0.15
        ? -clamp(currentDist - desiredDist, 0.6, 1.9)
        : 0;
    const zCandidates = needLateralFlank ? [2.6, -2.6, 1.4, -1.4, 0] : [0, 1.5, -1.5];
    const qAbility = this.ability(sim, hero, 'Q');
    const qWidth = qAbility?.width || 1.1;
    const nearbyMinions = this.enemyMinions(sim, 7);
    let bestPoint: Vec2 | null = null;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const zDelta of zCandidates) {
      const candidate = this.clampLaneWalkable(sim, {
        x: hero.position.x + radialDir.x * radialShift,
        z: clamp(hero.position.z + radialDir.z * radialShift + zDelta, -4.8, 4.8),
      });
      if (this.isPointInUnsafeEnemyTower(sim, hero, candidate))
        continue;
      const newDist = distance(candidate, target.position);
      const rangeFit = -Math.abs(newDist - desiredDist);
      let nearestMinion = 6;
      for (const m of nearbyMinions) {
        const d = distance(candidate, m.position);
        if (d < nearestMinion)
          nearestMinion = d;
      }
      const minionClearance = Math.min(3.2, nearestMinion) * 0.5;
      const blockers = needLateralFlank
        ? this.countLineBlockers(sim, hero, target, candidate, target.position, qWidth)
        : 0;
      const score = rangeFit + minionClearance - blockers * 2.2 - Math.abs(candidate.z) * 0.08;
      if (score > bestScore) {
        bestScore = score;
        bestPoint = candidate;
      }
    }
    return bestPoint;
  }
  private computeFarmSpacingPoint(sim: Simulation, hero: HeroEntity, targetMinion: MinionEntity): Vec2 | null {
    const enemyThreats = [
      ...this.enemyMinions(sim, 5.5),
      ...this.enemyHeroes(sim, hero.stats.attackRange + 2.5),
    ];
    if (enemyThreats.length === 0)
      return null;
    const minThreatDist = Math.min(...enemyThreats.map((e) => distance(hero.position, e.position)));
    const desiredStandDist = hero.stats.attackRange * 0.88;
    if (minThreatDist >= 3.2 && distance(hero.position, targetMinion.position) >= desiredStandDist * 0.82) {
      return null;
    }
    const homeDir = this.team === 0 ? -1 : 1;
    const desired = this.clampLaneWalkable(sim, {
      x: targetMinion.position.x + homeDir * desiredStandDist,
      z: clamp(hero.position.z * 0.7, -3.6, 3.6),
    });
    if (this.isPointInUnsafeEnemyTower(sim, hero, desired))
      return null;
    return desired;
  }
  private computeTacticalDashDirection(sim: Simulation, hero: HeroEntity, target: HeroEntity, ability: AbilityDefinition, imminentArea: DelayedAreaEntity | null, requireClearLineOfFire = false): Vec2 | null {
    const toTarget = this.safeDirection(hero.position, target.position, hero);
    const angles = [0.48, -0.48, 0.85, -0.85, 1.25, -1.25, 0];
    const desiredCombatDist = Math.max(2.8, hero.stats.attackRange * 0.84);
    const qAbility = this.ability(sim, hero, 'Q');
    const qWidth = qAbility?.width || 1.1;
    let bestDir: Vec2 | null = null;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const angle of angles) {
      const dir = rotate(toTarget, angle);
      const rawDest = this.clampToWorld(sim, add(hero.position, scale(dir, ability.maxDistance)));
      const dest = sim.navigation.closestPoint(rawDest);
      if (!dest)
        continue;
      if (this.isPointInUnsafeEnemyTower(sim, hero, dest))
        continue;
      if (imminentArea && distance(dest, imminentArea.position) <= imminentArea.radius + hero.radius + 0.3) {
        continue;
      }
      const dToTarget = distance(dest, target.position);
      if (dToTarget > hero.stats.attackRange + target.radius + 0.35 || dToTarget < 2.1)
        continue;
      const blockers = this.countLineBlockers(sim, hero, target, dest, target.position, qWidth);
      if (requireClearLineOfFire && blockers > 0)
        continue;
      const score = -Math.abs(dToTarget - desiredCombatDist) - blockers * 2.5 - Math.abs(dest.z) * 0.08;
      if (score > bestScore) {
        bestScore = score;
        bestDir = this.safeDirection(hero.position, dest, hero);
      }
    }
    return bestDir;
  }
  private computeMeleeEngageDashDirection(sim: Simulation, hero: HeroEntity, target: HeroEntity, ability: AbilityDefinition, tick: number, imminentArea: DelayedAreaEntity | null): Vec2 | null {
    const predicted = this.predictTactical(sim, target, Math.max(0.05, ability.castTime), tick);
    const toTarget = this.safeDirection(hero.position, predicted, hero);
    const angles = [0, 0.22, -0.22, 0.48, -0.48, 0.8, -0.8];
    const hitReach = Math.max(hero.stats.attackRange, ability.radius) + target.radius - 0.1;
    let bestDir: Vec2 | null = null;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const angle of angles) {
      const dir = angle === 0 ? toTarget : rotate(toTarget, angle);
      const rawDest = this.clampToWorld(sim, add(hero.position, scale(dir, ability.maxDistance)));
      const dest = sim.navigation.closestPoint(rawDest);
      if (!dest)
        continue;
      if (this.isPointInUnsafeEnemyTower(sim, hero, dest))
        continue;
      if (imminentArea && distance(dest, imminentArea.position) <= imminentArea.radius + hero.radius + 0.25) {
        continue;
      }
      const dToTarget = distance(dest, predicted);
      if (dToTarget > hitReach)
        continue;
      const score = -dToTarget - Math.abs(dest.z) * 0.05;
      if (score > bestScore) {
        bestScore = score;
        bestDir = this.safeDirection(hero.position, dest, hero);
      }
    }
    if (!bestDir)
      return null;
    const tuning = sim.catalog.difficulty[this.difficulty];
    const aimedDir = rotate(bestDir, (this.rng.next() * 2 - 1) * tuning.aimErrorRadians);
    const landingRaw = this.clampToWorld(sim, add(hero.position, scale(aimedDir, ability.maxDistance)));
    const landingPoint = sim.navigation.closestPoint(landingRaw) ?? landingRaw;
    if (this.isPointInUnsafeEnemyTower(sim, hero, landingPoint)) {
      return bestDir;
    }
    return aimedDir;
  }
  private computeEscapeDashDirection(sim: Simulation, hero: HeroEntity, threat: Entity, ability: AbilityDefinition, imminentArea: DelayedAreaEntity | null): Vec2 | null {
    const baseGoal = this.ownBase(sim)?.position ?? { x: this.team === 0 ? -95 : 95, z: 0 };
    const homeVec = this.safeDirection(hero.position, baseGoal, hero);
    const awayThreat = this.safeDirection(threat.position, hero.position, hero);
    const primary = normalize(add(scale(homeVec, 0.7), scale(awayThreat, 0.5)));
    for (const angle of [0, 0.45, -0.45, 0.9, -0.9]) {
      const dir = rotate(primary, angle);
      const rawDest = this.clampToWorld(sim, add(hero.position, scale(dir, ability.maxDistance)));
      const dest = sim.navigation.closestPoint(rawDest);
      if (!dest)
        continue;
      if (this.isPointInUnsafeEnemyTower(sim, hero, dest))
        continue;
      if (imminentArea && distance(dest, imminentArea.position) <= imminentArea.radius + hero.radius + 0.25) {
        continue;
      }
      return this.safeDirection(hero.position, dest, hero);
    }
    return null;
  }
  private findThreateningDelayedArea(sim: Simulation, hero: HeroEntity, _tick: number): DelayedAreaEntity | null {
    if (this.difficulty !== 'high')
      return null;
    for (const area of sim.state.delayedAreas) {
      if (area.team === this.team)
        continue;
      if (distance(area.position, hero.position) <= area.radius + hero.radius + 0.25) { return area; }
    }
    return null;
  }
  private computeAreaDodgePoint(sim: Simulation, hero: HeroEntity, area: DelayedAreaEntity): Vec2 | null {
    const away = this.safeDirection(area.position, hero.position, hero);
    const homeDir = this.team === 0 ? -1 : 1;
    const candidates = [
      add(area.position, scale(away, area.radius + hero.radius + 0.9)),
      { x: area.position.x + homeDir * (area.radius + hero.radius + 0.9), z: hero.position.z },
      { x: hero.position.x, z: area.position.z >= 0 ? -4.2 : 4.2 },
    ];
    for (const raw of candidates) {
      const clamped = this.clampLaneWalkable(sim, raw);
      if (this.isPointInUnsafeEnemyTower(sim, hero, clamped))
        continue;
      if (distance(clamped, area.position) > area.radius + hero.radius + 0.2) { return clamped; }
    }
    return null;
  }
  private pushValidMove(sim: Simulation, hero: HeroEntity, goal: Vec2, commands: SimCommand[]): void {
    if (!isFiniteVec(goal))
      return;
    const clamped = this.clampToWorld(sim, goal);
    const snapped = sim.navigation.closestPoint(clamped);
    if (!snapped || !isFiniteVec(snapped))
      return;
    if (distance(hero.position, snapped) <= 0.12)
      return;
    if (!sim.navigation.findPath(hero.position, snapped).success)
      return;
    commands.push({ type: 'move', heroId: hero.id, point: snapped });
  }
  private safeDirection(from: Vec2, to: Vec2, hero: HeroEntity): Vec2 {
    const delta = sub(to, from);
    if (length(delta) >= 0.002) { return normalize(delta); }
    if (length(hero.facing) >= 0.002) { return normalize(hero.facing); }
    return { x: this.team === 0 ? 1 : -1, z: 0 };
  }
  private clampToWorld(sim: Simulation, point: Vec2): Vec2 {
    const w = sim.catalog.map.world;
    return { x: clamp(point.x, w.minX + 1, w.maxX - 1), z: clamp(point.z, w.minZ + 0.5, w.maxZ - 0.5) };
  }
  private clampLaneWalkable(sim: Simulation, point: Vec2): Vec2 {
    const w = sim.catalog.map.world;
    const halfLane = Math.max(3, sim.catalog.map.laneWidth * 0.5 - 0.8);
    return { x: clamp(point.x, w.minX + 3, w.maxX - 3), z: clamp(point.z, -halfLane, halfLane) };
  }
  // ===========================================================================
  // Shared Anchor & Query Helpers
  // ===========================================================================
  private safePushPoint(sim: Simulation, hero: HeroEntity): Vec2 {
    const ownMinions = this.ownMinions(sim, 30);
    if (ownMinions.length > 0) {
      const front = ownMinions.sort((a, b) => this.team === 0 ? b.position.x - a.position.x : a.position.x - b.position.x)[0];
      if (front) { return add(front.position, { x: this.team === 0 ? -2.5 : 2.5, z: 0 }); }
    }
    const ownTower = this.ownOuterTower(sim);
    if (ownTower) { return add(ownTower.position, { x: this.team === 0 ? -3 : 3, z: 0 }); }
    return this.stagingPoint(sim, hero);
  }
  private stagingPoint(sim: Simulation, hero: HeroEntity): Vec2 {
    const base = this.ownBase(sim);
    if (base) { return add(base.position, { x: hero.team === 0 ? 12 : -12, z: 0 }); }
    return { x: hero.team === 0 ? -85 : 85, z: 0 };
  }
  private castAtUnit(hero: HeroEntity, ability: AbilityDefinition, target: Entity): SimCommand | null {
    if (distance(hero.position, target.position) > ability.range + target.radius) { return null; }
    if (target.kind === 'structure' && target.invulnerable) { return null; }
    return {
      type: 'cast',
      heroId: hero.id,
      slot: ability.slot,
      targetId: target.id,
      direction: null,
      point: null,
    };
  }
  private castAtDirection(sim: Simulation, hero: HeroEntity, ability: AbilityDefinition, target: Entity): SimCommand | null {
    if (distance(hero.position, target.position) > Math.max(ability.range, ability.maxDistance) + target.radius) {
      return null;
    }
    return {
      type: 'cast',
      heroId: hero.id,
      slot: ability.slot,
      targetId: null,
      direction: this.aimDirection(sim, hero, target, ability),
      point: null,
    };
  }
  private castAtPoint(sim: Simulation, hero: HeroEntity, ability: AbilityDefinition, target: Entity): SimCommand | null {
    const point = this.aimPoint(sim, hero, target, ability);
    if (!point) { return null; }
    if (distance(hero.position, point) > ability.range + 0.8) { return null; }
    return { type: 'cast', heroId: hero.id, slot: ability.slot, targetId: null, direction: null, point };
  }
  private aimPoint(sim: Simulation, hero: HeroEntity, target: Entity, ability: AbilityDefinition): Vec2 | null {
    const tuning = sim.catalog.difficulty[this.difficulty];
    const travel = Math.max(0.1, ability.delay + ability.castTime + 0.15);
    const predicted = this.predict(target, travel);
    const dx = (this.rng.next() * 2 - 1) * tuning.aimErrorMeters;
    const dz = (this.rng.next() * 2 - 1) * tuning.aimErrorMeters;
    let point = add(predicted, { x: dx, z: dz });
    const dist = distance(hero.position, point);
    const maxRange = Math.max(0.5, ability.range - 0.15);
    if (dist > maxRange) { point = add(hero.position, scale(normalize(sub(point, hero.position)), maxRange)); }
    if (!Number.isFinite(point.x) || !Number.isFinite(point.z)) { return null; }
    return point;
  }
  private aimDirection(sim: Simulation, hero: HeroEntity, target: Entity, ability: AbilityDefinition): Vec2 {
    const tuning = sim.catalog.difficulty[this.difficulty];
    const travel = Math.max(0.05, ability.maxDistance / Math.max(1, ability.projectileSpeed) + ability.castTime);
    const predicted = this.predict(target, travel);
    const raw = normalize(sub(predicted, hero.position));
    const error = (this.rng.next() * 2 - 1) * tuning.aimErrorRadians;
    return rotate(raw, error);
  }
  private predict(target: Entity, seconds: number): Vec2 {
    if (target.kind === 'structure' || this.difficulty === 'low') { return copyVec(target.position); }
    const tracked = this.tracked.get(target.id);
    if (!tracked) { return copyVec(target.position); }
    const leadScale = this.difficulty === 'high' ? 1 : 0.6;
    return add(target.position, scale(tracked.velocity, seconds * leadScale));
  }
  private ability(sim: Simulation, hero: HeroEntity, slot: AbilitySlot): AbilityDefinition | null {
    const id = sim.catalog.heroes[hero.definitionId]?.abilities[slot];
    return id ? sim.catalog.abilities[id] ?? null : null;
  }
  private canUse(hero: HeroEntity, ability: AbilityDefinition): boolean {
    return hero.cooldowns[ability.slot] <= 0 && hero.mana >= ability.manaCost;
  }
  private isReactionReady(id: number, tick: number): boolean {
    const first = this.firstSeen.get(id);
    return first !== undefined && tick - first >= this.tuning.reactionTicks;
  }
  private isStunned(hero: HeroEntity): boolean {
    return hero.statuses.some((status) => status.kind === 'stun');
  }
  private hasOwnZoneNear(sim: Simulation, hero: HeroEntity, point: Vec2): boolean {
    return sim.state.zones.some((zone) => zone.sourceHeroId === hero.id && distance(zone.position, point) <= zone.radius + 0.6);
  }
  private enemyHeroes(sim: Simulation, range: number): HeroEntity[] {
    const hero = sim.getHero(this.team, this.slotIndex);
    if (!hero) { return []; }
    return sim.state.entities.filter((entity): entity is HeroEntity => entity.kind === 'hero' &&
      entity.alive &&
      entity.team !== this.team &&
      distance(entity.position, hero.position) <= range);
  }
  private enemyMinions(sim: Simulation, range: number): MinionEntity[] {
    const hero = sim.getHero(this.team, this.slotIndex);
    if (!hero) { return []; }
    return sim.state.entities.filter((entity): entity is MinionEntity => entity.kind === 'minion' &&
      entity.alive &&
      entity.team !== this.team &&
      distance(entity.position, hero.position) <= range);
  }
  private ownMinions(sim: Simulation, range: number, around?: Vec2): MinionEntity[] {
    const hero = sim.getHero(this.team, this.slotIndex);
    if (!hero) { return []; }
    const center = around ?? hero.position;
    return sim.state.entities.filter((entity): entity is MinionEntity => entity.kind === 'minion' &&
      entity.alive &&
      entity.team === this.team &&
      distance(entity.position, center) <= range);
  }
  private nextEnemyStructure(sim: Simulation): StructureEntity | null {
    for (const id of sim.catalog.map.pushOrder[this.team]) {
      const entity = sim.state.entities.find((candidate): candidate is StructureEntity => candidate.kind === 'structure' && candidate.definitionId === id);
      if (entity && entity.alive && !entity.invulnerable) { return entity; }
    }
    return null;
  }
  private threatenedOwnStructure(sim: Simulation): StructureEntity | null {
    for (const entity of sim.state.entities) {
      if (!entity.alive || entity.kind !== 'structure' || entity.team !== this.team) { continue; }
      const threatened = sim.state.entities.some((candidate) => candidate.alive &&
        candidate.team !== this.team &&
        candidate.kind !== 'structure' &&
        distance(candidate.position, entity.position) <= 13);
      if (threatened) { return entity; }
    }
    return null;
  }
  private ownBase(sim: Simulation): StructureEntity | null {
    return (sim.state.entities.find((entity): entity is StructureEntity => entity.kind === 'structure' &&
      entity.team === this.team &&
      entity.structureKind === 'base') ?? null);
  }
  private ownOuterTower(sim: Simulation): StructureEntity | null {
    const id = this.team === 0 ? 'blue-outer-tower' : 'red-outer-tower';
    return (sim.state.entities.find((entity): entity is StructureEntity => entity.kind === 'structure' &&
      entity.definitionId === id &&
      (!sim.catalog.rules.liveTowerAnchors || entity.alive)) ?? null);
  }
  private nearFriendlyTower(sim: Simulation, point: Vec2): boolean {
    return sim.state.entities.some((entity) => entity.kind === 'structure' &&
      entity.alive &&
      entity.team === this.team &&
      entity.attackRange > 0 &&
      distance(entity.position, point) <= entity.attackRange + 1);
  }
  private nearEnemyTower(sim: Simulation, point: Vec2): boolean {
    return sim.state.entities.some((entity) => entity.kind === 'structure' &&
      entity.alive &&
      entity.team !== this.team &&
      entity.attackRange > 0 &&
      distance(entity.position, point) <= entity.attackRange + 1.5);
  }
}


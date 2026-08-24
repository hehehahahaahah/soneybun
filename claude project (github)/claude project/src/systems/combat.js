import * as THREE from 'three';
import { weaponById } from '../data/weapons.js';
import { characterById } from '../data/characters.js';
import { buildWeaponModel } from '../entities/models.js';
import { raycastWorld, distanceToBody } from '../systems/physics.js';
import { clamp01, damp } from '../core/mathx.js';
import { audio } from '../core/audio.js';

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _origin = new THREE.Vector3();
const _ray = new THREE.Vector3();   // hitscan direction — must survive item procs

/* Abilities are addressed by action, not by key: the settings screen can move
   any of them onto any key or mouse button, and nothing downstream cares. */
export const SECONDARY_ACTION = 'secondary';
export const UTILITY_ACTION = 'utility';
export const SPECIAL_ACTION = 'special';

/**
 * Weapon handling and damage resolution.
 *
 * All damage to enemies funnels through `damageEnemy` so crits, item damage
 * modifiers, lifesteal and on-hit procs are applied in exactly one place.
 */
export class Combat {
  constructor(game) {
    this.game = game;
    this.weapon = null;
    this.weaponModel = null;
    this.character = null;
    this.primaryTimer = 0;
    this.secondaryTimer = 0;
    this.utilityTimer = 0;
    this.utilityCharges = 1;
    this.specialTimer = 0;
    this.bastionTimer = 0;
    this.chargeTime = 0;
    this.charging = false;
    this.heat = 0;
    this.firing = false;
    this.beamActive = false;
    this.ctx = this._buildContext();
  }

  setCharacter(characterId) {
    this.character = characterById(characterId);
    this.utilityCharges = this.character.utility.charges ?? 1;
    this.utilityTimer = 0;
    this.specialTimer = 0;
  }

  /** Max utility charges: the character's own plus anything items grant. */
  get maxUtilityCharges() {
    const extra = Math.max(0, (this.game.player?.stats.maxDashCharges ?? 1) - 1);
    return (this.character?.utility.charges ?? 1) + extra;
  }

  equip(weaponId) {
    const player = this.game.player;
    const mount = player.model.userData.weaponMount;
    if (this.weaponModel) {
      this.weaponModel.traverse((c) => {
        if (c.geometry) c.geometry.dispose();
        if (c.material) (Array.isArray(c.material) ? c.material : [c.material]).forEach((m) => m.dispose());
      });
      mount.remove(this.weaponModel);
    }
    this.weapon = weaponById(weaponId);
    this.weaponModel = buildWeaponModel(this.weapon);
    mount.add(this.weaponModel);
    player.model.userData.muzzle = this.weaponModel.userData.muzzle;
    this.primaryTimer = 0;
    this.secondaryTimer = 0;
    this.heat = 0;
  }

  // ------------------------------------------------------------------ per-frame
  update(dt, input, player) {
    const stats = player.stats;
    this.primaryTimer = Math.max(0, this.primaryTimer - dt);
    this.secondaryTimer = Math.max(0, this.secondaryTimer - dt);
    this.firing = false;

    if (player.dead || !this.weapon) return;

    const primary = this.weapon.primary;
    const secondary = this.weapon.secondary;
    const canAct = !this.game.paused;

    // ---- Secondary: Q, charged or instant ----
    const secondaryHeld = input.actionDown(SECONDARY_ACTION);
    if (secondary.charge) {
      if (secondaryHeld && this.secondaryTimer <= 0 && canAct) {
        this.charging = true;
        this.chargeTime = Math.min(secondary.charge, this.chargeTime + dt);
      } else if (this.charging) {
        const t = this.chargeTime / secondary.charge;
        this.charging = false;
        if (this.chargeTime >= (secondary.minCharge ?? 0.15)) this._fireAbility(secondary, t);
        this.chargeTime = 0;
      }
    } else if (input.actionPressed(SECONDARY_ACTION) && this.secondaryTimer <= 0 && canAct) {
      this._fireAbility(secondary, 1);
    }

    // ---- Utility (Shift): charge-based, character-defined ----
    const util = this.character?.utility;
    if (util) {
      const maxCharges = this.maxUtilityCharges;
      const cd = util.cooldown * stats.cooldownMult * stats.dashCooldownMult;
      if (this.utilityCharges < maxCharges) {
        this.utilityTimer -= dt;
        if (this.utilityTimer <= 0) {
          this.utilityCharges = Math.min(maxCharges, this.utilityCharges + 1);
          this.utilityTimer = cd;
        }
      } else {
        this.utilityTimer = 0;
      }
      if (canAct && this.utilityCharges > 0 && input.actionPressed(UTILITY_ACTION)) {
        this.utilityCharges--;
        if (this.utilityTimer <= 0) this.utilityTimer = cd;
        this._fireAbility(util, 1, false, 'utility');
      }
    }

    // ---- Special (R) ----
    const special = this.character?.special;
    if (special) {
      this.specialTimer = Math.max(0, this.specialTimer - dt);
      if (canAct && this.specialTimer <= 0 && input.actionPressed(SPECIAL_ACTION)) {
        this.specialTimer = special.cooldown * stats.cooldownMult;
        this._fireAbility(special, 1, false, 'special');
      }
    }

    // ---- Bastion field pulses while the buff is up ----
    this._tickBastion(dt, player);

    // ---- Primary ----
    const wantPrimary = primary.hold ? input.actionDown('primary') : input.actionPressed('primary');
    if (wantPrimary && this.primaryTimer <= 0 && canAct && !this.charging) {
      const interval = primary.cooldown / Math.max(0.05, stats.attackSpeed);
      this.primaryTimer = interval;
      this.firing = true;
      this._fireAbility(primary, 1, true);
    }
    const primaryHeld = input.actionDown('primary');
    if (!primaryHeld && primary.beam) {
      this.heat = damp(this.heat, 0, 2.4, dt);
      primary.onRelease?.(this.ctx);
    }
    this.beamActive = !!(primary.beam && primaryHeld);

    // Weapon visual: emitter glow tracks heat/charge.
    if (this.weaponModel?.userData.glow) {
      const g = this.weaponModel.userData.glow;
      const t = this.charging ? this.chargeTime / (secondary.charge || 1) : this.heat;
      g.material.opacity = 0.45 + t * 0.55 + (this.firing ? 0.4 : 0);
      g.scale.setScalar(1 + t * 1.6);
    }
  }

  _fireAbility(ability, chargeRatio, isPrimary = false, kind = isPrimary ? 'primary' : 'secondary') {
    const player = this.game.player;
    this.ctx.dmg = player.stats.damage;
    _origin.copy(player.muzzlePosition);
    this.ctx.origin = _origin;
    player.aimDirection(_dir);
    this.ctx.dir = _dir;
    this.ctx.aimPoint = player.aimPoint;
    this.ctx.chargeRatio = chargeRatio;

    // One report per ability, before it fires: a weapon whose ability kills the
    // frame it goes off should still have been heard going off.
    if (!ability.silent) {
      audio.shoot(this.weapon?.model || 'pistol', _origin,
        kind === 'secondary' ? 0.72 : kind === 'primary' ? 1 : 0.85);
    }

    try {
      ability.fire(this.ctx, chargeRatio);
    } catch (err) {
      console.error(`Weapon "${this.weapon.id}" ability failed`, err);
    }

    if (kind === 'secondary') {
      this.secondaryTimer = ability.cooldown * player.stats.cooldownMult;
      this.game.inventory.trigger('onSecondary', { ability });
    }
  }

  /** Bastion is a field, not an instant: it pulses while its buff is alive. */
  _tickBastion(dt, player) {
    const buff = player.buffs.get('bastion');
    if (!buff) { this.bastionTimer = 0; return; }
    this.bastionTimer -= dt;
    if (this.bastionTimer > 0) return;
    this.bastionTimer = 0.45;
    const radius = buff.extra?.radius ?? 12;
    this.game.fxApi.ring(player.position, radius * 0.55, radius, buff.extra?.color ?? 0x6fd0ff, 0.45, 0.55);
    for (const e of this.game.enemies.inRadius(player.position, radius)) {
      e.applyStatus('chill', 1.2, { slow: 0.4 });
    }
  }

  reduceCooldowns(seconds) {
    this.secondaryTimer = Math.max(0, this.secondaryTimer - seconds);
    this.specialTimer = Math.max(0, this.specialTimer - seconds);
    this.utilityTimer = Math.max(0, this.utilityTimer - seconds);
  }

  // ------------------------------------------------------------------ damage
  /**
   * The single entry point for hurting an enemy.
   * opts: { proc, source, crit, knockback, knockbackDir, chill, freeze, lifesteal, hitPoint, noSplash }
   */
  damageEnemy(enemy, amount, opts = {}) {
    if (!enemy || enemy.dead || amount <= 0) return 0;
    const player = this.game.player;
    const stats = player.stats;
    const proc = opts.proc ?? 1;

    // Crit roll (skipped for damage-over-time and item procs with proc 0).
    let isCrit = opts.crit ?? false;
    if (opts.crit === undefined && proc > 0) isCrit = this.game.rng.next() < stats.crit;
    let damage = amount * (isCrit ? stats.critDamage : 1);

    damage = this.game.inventory.modifyDamage({ enemy, damage, isCrit, proc });

    const dealt = enemy.takeDamage(damage, { ...opts, crit: isCrit });

    // Lifesteal (weapon-specific plus item-wide)
    const steal = (opts.lifesteal ?? 0) + stats.lifesteal;
    if (steal > 0 && dealt > 0) player.heal(dealt * steal, null, true);

    if (proc > 0) {
      this.game.inventory.trigger('onHit', {
        enemy, damage: dealt, isCrit, proc, source: opts.source, noSplash: opts.noSplash,
      });
      if (isCrit) this.game.inventory.trigger('onCrit', { enemy, damage: dealt, proc });
    }

    // The hit sound is pitched by how much of the target it removed, so a
    // chip and a nearly-lethal blow do not read the same.
    if (dealt > 0) {
      audio.hit(opts.hitPoint || enemy.center, clamp01(dealt / Math.max(1, enemy.maxHealth) * 3), isCrit);
    }
    this.game.ui.flashCrosshair(enemy.dead ? 'kill' : 'hit');
    return dealt;
  }

  areaDamage(position, radius, amount, opts = {}) {
    const targets = this.game.enemies.inRadius(position, radius, opts.exclude || null);
    let total = 0;
    for (const e of targets) {
      // Linear falloff keeps splash from out-damaging direct hits.
      const d = e.position.distanceTo(position);
      const falloff = 1 - clamp01(d / radius) * 0.42;
      const o = { ...opts };
      if (opts.force) {
        o.knockback = opts.force;
        o.knockbackDir = _v.copy(e.position).sub(position).setY(0.4).normalize().clone();
      }
      total += this.damageEnemy(e, amount * falloff, o);
    }
    return total;
  }

  /** Lightning that leaps between nearby enemies with per-jump falloff. */
  chainFrom(source, jumps, damage, range, color = 0x9fd0ff, falloff = 1) {
    let current = source;
    const hit = new Set([source]);
    let dmg = damage;
    for (let i = 0; i < jumps; i++) {
      const candidates = this.game.enemies
        .inRadius(current.center ?? current.position, range)
        .filter((e) => !hit.has(e));
      if (!candidates.length) break;
      candidates.sort((a, b) => a.position.distanceToSquared(current.position) - b.position.distanceToSquared(current.position));
      const next = candidates[0];
      hit.add(next);
      this.game.fx.lightning(current.center ?? current.position, next.center, color, 0.15, 5);
      this.damageEnemy(next, dmg, { proc: 0.2, source: 'Chain' });
      dmg *= falloff;
      current = next;
    }
  }

  // ------------------------------------------------------------------ weapon API
  _buildContext() {
    const game = this.game;
    const self = this;

    return {
      dmg: 0,
      origin: new THREE.Vector3(),
      dir: new THREE.Vector3(),
      aimPoint: new THREE.Vector3(),
      chargeRatio: 0,
      get fx() { return game.fxApi; },
      get player() { return game.player; },

      getHeat() { return self.heat; },
      setHeat(v) { self.heat = clamp01(v); },
      decayHeat() { self.heat *= 0.5; },

      recoil(amount) { game.player.addRecoil(amount); },
      shake(amount) { game.engine.addShake(amount); },
      impulse(vec) { game.player.applyImpulse(vec); },

      /** Instant-hit shot. Returns the enemy hit, or null. */
      hitscan(spec) {
        const dir = _ray.copy(self.ctx.dir);
        if (spec.spread) {
          dir.x += (game.rng.next() - 0.5) * spec.spread * 2;
          dir.y += (game.rng.next() - 0.5) * spec.spread * 2;
          dir.z += (game.rng.next() - 0.5) * spec.spread * 2;
          dir.normalize();
        }
        const origin = self.ctx.origin;
        const range = spec.range ?? 120;
        let remaining = spec.pierce ?? 0;
        let travelled = 0;
        let from = origin.clone();
        let firstHit = null;
        const excluded = new Set();

        game.fxApi.muzzle(origin, dir, spec.color ?? 0xffd58a, spec.thick ? 1.6 : 1);
        // Teammates see the tracer, not the maths behind it: one small message
        // per shot, and their copy of the beam lands in the same place.
        game.coop?.onLocalShot({
          kind: 'beam', x: origin.x, y: origin.y, z: origin.z,
          dx: dir.x, dy: dir.y, dz: dir.z,
          x2: origin.x + dir.x * range, y2: origin.y + dir.y * range, z2: origin.z + dir.z * range,
          c: spec.color ?? 0xffd58a,
        });

        while (travelled <= range) {
          const worldHit = raycastWorld(from, dir, range - travelled, game.arena);
          let enemyHit = null;
          const eh = game.enemies.raycast(from, dir, range - travelled);
          if (eh && !excluded.has(eh.enemy)) enemyHit = eh;
          else if (eh) {
            // Skip already-pierced enemies by nudging past them.
            from.addScaledVector(dir, eh.distance + 0.4);
            travelled += eh.distance + 0.4;
            continue;
          }

          if (enemyHit && (!worldHit || enemyHit.distance <= worldHit.distance)) {
            const point = from.clone().addScaledVector(dir, enemyHit.distance);
            if (spec.tracer || spec.beam) {
              game.fxApi.beam(travelled === 0 ? origin : from, point, spec.color ?? 0xffd58a, spec.beam ?? 0.09, spec.thick ?? 0.035);
            }
            const falloffMult = spec.falloff ? falloffScale(enemyHit.distance + travelled, spec.falloff) : 1;
            self.damageEnemy(enemyHit.enemy, spec.damage * falloffMult, {
              proc: spec.proc ?? 1, source: self.weapon?.name, hitPoint: point,
              knockback: spec.knockback ?? 0, knockbackDir: dir.clone(),
              lifesteal: spec.lifesteal ?? 0,
            });
            game.fxApi.impact(point, dir.clone().negate(), spec.color ?? 0xffd58a, spec.thick ? 1.6 : 1);
            firstHit ??= enemyHit.enemy;
            excluded.add(enemyHit.enemy);
            if (remaining <= 0) return firstHit;
            remaining--;
            from = point.clone();
            travelled += enemyHit.distance + 0.05;
            continue;
          }

          // Hit the world (or nothing).
          const dist = worldHit ? worldHit.distance : range - travelled;
          const point = from.clone().addScaledVector(dir, dist);
          if (spec.tracer || spec.beam) {
            game.fxApi.beam(travelled === 0 ? origin : from, point, spec.color ?? 0xffd58a, spec.beam ?? 0.09, spec.thick ?? 0.035);
          }
          if (worldHit) game.fxApi.impact(point, dir.clone().negate(), spec.color ?? 0xffd58a, 0.8);
          return firstHit;
        }
        return firstHit;
      },

      spawnBullet(spec) {
        const dir = _v2.copy(self.ctx.dir);
        if (spec.spread) {
          dir.x += (game.rng.next() - 0.5) * spec.spread * 2;
          dir.y += (game.rng.next() - 0.5) * spec.spread * 2;
          dir.z += (game.rng.next() - 0.5) * spec.spread * 2;
          dir.normalize();
        }
        game.fxApi.muzzle(self.ctx.origin, dir, spec.color ?? 0xffffff);
        const o = self.ctx.origin;
        game.coop?.onLocalShot({
          kind: 'bullet', x: o.x, y: o.y, z: o.z,
          dx: dir.x, dy: dir.y, dz: dir.z, sp: spec.speed ?? 60,
          r: spec.radius, l: spec.life, g: spec.gravity, c: spec.color ?? 0xffffff,
          tr: spec.trail, gl: spec.glow,
        });
        return game.projectiles.spawn({
          ...spec,
          position: self.ctx.origin.clone(),
          velocity: dir.clone().multiplyScalar(spec.speed ?? 60),
          source: self.weapon?.name,
        });
      },

      spawnMortar(spec) {
        game.projectiles.spawnMortar({ ...spec, source: self.weapon?.name });
      },

      /** Cone attack in front of the player. */
      cone(spec) {
        const origin = self.ctx.origin;
        const dir = self.ctx.dir;
        const cosLimit = Math.cos(spec.angle ?? 0.8);
        const targets = game.enemies.inRadius(origin, spec.range ?? 12);
        for (const e of targets) {
          _v.copy(e.center).sub(origin).normalize();
          if (_v.dot(dir) < cosLimit) continue;
          self.damageEnemy(e, spec.damage, {
            proc: spec.proc ?? 1, source: self.weapon?.name,
            knockback: spec.knockback ?? 0,
            knockbackDir: _v.clone().setY(0.35).normalize(),
          });
        }
        game.fxApi.muzzle(origin, dir, spec.color ?? 0xffa050, 2.4);
      },

      /** Wide melee arc centred on the aim direction. */
      melee(spec) {
        const player = game.player;
        const origin = player.chestPosition;
        const dir = self.ctx.dir;
        const cosLimit = Math.cos(spec.angle ?? 1.4);
        const targets = game.enemies.inRadius(origin, spec.range ?? 5);
        let any = false;
        for (const e of targets) {
          _v.copy(e.center).sub(origin).normalize();
          if (_v.dot(dir) < cosLimit) continue;
          any = true;
          self.damageEnemy(e, spec.damage, {
            proc: spec.proc ?? 1, source: self.weapon?.name, lifesteal: spec.lifesteal ?? 0,
            knockback: 5, knockbackDir: _v.clone().setY(0.3).normalize(),
          });
        }
        // Arc sweep visual
        const steps = 9;
        const base = Math.atan2(dir.x, dir.z);
        for (let i = 0; i < steps; i++) {
          const a = base + (i / (steps - 1) - 0.5) * (spec.angle ?? 1.4) * 2;
          const r = spec.range ?? 5;
          const p1 = origin.clone().add(_v.set(Math.sin(a) * r * 0.45, -0.1, Math.cos(a) * r * 0.45));
          const p2 = origin.clone().add(_v.set(Math.sin(a) * r, 0.15, Math.cos(a) * r));
          game.fxApi.beam(p1, p2, spec.color ?? 0xa15bff, 0.16, 0.06);
        }
        if (any) game.engine.addShake(0.08);
      },

      /**
       * Teleporting slash that damages everything along the path.
       *
       * Goes exactly where you are looking, in three dimensions. It used to
       * flatten the aim to the horizontal and then drop you onto the ground at
       * the far end, which meant it could not be used to cross a gap, get onto
       * a ledge, or extend a jump — the three things a blink is for. Now it
       * takes the full aim vector, and if you were in the air you stay there.
       */
      blinkSlash(spec) {
        const player = game.player;
        const dir = player.aimDirection(_v).clone();
        if (dir.lengthSq() < 1e-6) dir.set(Math.sin(player.yaw), 0, Math.cos(player.yaw));
        dir.normalize();

        const start = player.position.clone();
        const from = player.chestPosition.clone();
        const hit = raycastWorld(from, dir, spec.distance, game.arena);
        let dist = hit ? Math.max(1, hit.distance - 1) : spec.distance;

        // Walk the landing point back until it is somewhere a body can be.
        const end = new THREE.Vector3();
        for (let i = 0; i < 6; i++) {
          end.copy(start).addScaledVector(dir, dist);
          const floor = game.arena.groundHeightAt(end.x, end.z, end.y + player.height);
          if (end.y < floor) end.y = floor;
          if (!game.arena.isInsideSolid(end.x, end.y + player.height * 0.5, end.z, player.radius)) break;
          dist *= 0.7;
        }

        // Damage everything on the swept line.
        const steps = Math.max(2, Math.ceil(dist / 2));
        const hitSet = new Set();
        const p = new THREE.Vector3();
        for (let i = 0; i <= steps; i++) {
          p.copy(start).lerp(end, i / steps);
          p.y += 1;
          for (const e of game.enemies.inRadius(p, spec.radius)) {
            if (hitSet.has(e)) continue;
            hitSet.add(e);
            self.damageEnemy(e, spec.damage, {
              proc: spec.proc ?? 1, source: self.weapon?.name, lifesteal: spec.lifesteal ?? 0,
            });
          }
          game.fxApi.glow(p, { color: spec.color, size: 1.4, life: 0.3, grow: 1.2 });
        }
        game.fxApi.beam(start.clone().setY(start.y + 1), end.clone().setY(end.y + 1), spec.color, 0.3, 0.3);

        player.position.copy(end);
        // Keep the momentum you arrived with rather than being planted. Blinking
        // upward gives you the height; blinking mid-jump does not cancel it.
        player.velocity.multiplyScalar(0.3);
        if (dir.y > 0.05) player.velocity.y = Math.max(player.velocity.y, dir.y * 6);
        player.grounded = false;
        player.dashIFrames = Math.max(player.dashIFrames || 0, 0.2);
        player.snapCamera();
        game.fxApi.explosion(end, 4, spec.color, 0.7);
      },

      /**
       * A punch that takes the target apart.
       *
       * Everything a gun does happens at the far end of a line; a fist has to
       * be earned by standing in the thing's reach. The payoff for that is that
       * a connecting hit does not just damage what it lands on — it detonates
       * it, and whatever is standing next to it takes the blast. Which is why
       * the weapon gets better the worse your position is.
       */
      punch(spec) {
        const player = game.player;
        const dir = self.ctx.dir;
        // The strike volume sits in front of the chest rather than at the
        // muzzle: a gauntlet aimed steeply down should still hit the thing
        // standing on your toes.
        const centre = player.chestPosition.clone().addScaledVector(dir, spec.reach ?? 2.4);
        const targets = game.enemies.inRadius(centre, spec.radius ?? 2.9);

        let landed = 0;
        for (const e of targets) {
          const dealt = self.damageEnemy(e, spec.damage, {
            proc: spec.proc ?? 1, source: self.weapon?.name,
            lifesteal: spec.lifesteal ?? 0,
            knockback: spec.knockback ?? 14,
            knockbackDir: _v.copy(e.center).sub(player.chestPosition).setY(0.45).normalize().clone(),
            hitPoint: e.center.clone(),
          });
          if (dealt <= 0) continue;
          landed++;

          // The detonation. Excluding the struck enemy keeps the direct hit and
          // the blast from stacking on the same body, which would make the
          // weapon's single-target damage twice what its card claims.
          if (spec.burst) {
            self.areaDamage(e.center, spec.burstRadius ?? 5.2, spec.burst, {
              proc: 0.5, source: self.weapon?.name, exclude: e,
              force: (spec.knockback ?? 14) * 0.8,
            });
          }
          game.fxApi.explosion(e.center, spec.burstRadius ?? 5.2, spec.color ?? 0xff5a2a, e.dead ? 1.1 : 0.7);
          game.fxApi.bloodSpray(e.center, dir, spec.color ?? 0xff5a2a, e.dead ? 16 : 7);
          audio.gib(e.center);
        }

        // Feedback happens whether or not it connected — a whiffed punch that
        // makes no sound and moves nothing feels like the input was dropped.
        game.fxApi.ring(centre, 0.3, spec.radius ?? 2.9, spec.color ?? 0xff5a2a, 0.26, landed ? 0.9 : 0.4);
        game.fxApi.muzzle(centre, dir, spec.color ?? 0xff5a2a, landed ? 2.2 : 1);
        player.addRecoil(landed ? 2.6 : 1.2);
        game.engine.addShake(landed ? 0.16 : 0.04);
        // A small step into the swing, so a fight at fist range is a forward
        // press rather than a shuffle to stay in contact.
        if (spec.lunge) player.velocity.addScaledVector(dir.clone().setY(0).normalize(), spec.lunge);
        return landed;
      },

      /**
       * Ground slam.
       *
       * Drives the player straight into the floor and lets the floor do the
       * rest. Damage and radius scale with how far they fell to get there, so
       * the ability reads as one continuous idea with the jump: get high, come
       * down on something. Used flat-footed it is still a decent panic button,
       * just not the one worth setting up for.
       */
      groundSlam(spec) {
        const player = game.player;
        const floor = game.arena.groundHeightAt(player.position.x, player.position.z, player.position.y + 0.6);
        const fell = Math.max(0, player.position.y - floor);
        const scale = 1 + clamp01(fell / (spec.heightReference ?? 11)) * (spec.heightBonus ?? 1.0);

        player.position.y = floor;
        player.velocity.set(0, 0, 0);
        player.grounded = true;
        player.jumpsUsed = 0;
        player.dashIFrames = Math.max(player.dashIFrames || 0, 0.28);
        player.snapCamera();

        const radius = (spec.radius ?? 11) * scale;
        const centre = player.position.clone();
        centre.y += 0.35;
        self.areaDamage(centre, radius, spec.damage * scale, {
          proc: spec.proc ?? 1, source: self.weapon?.name,
          force: (spec.knockback ?? 30) * scale,
        });

        const color = spec.color ?? 0xff5a2a;
        game.fxApi.explosion(centre, radius * 0.62, color, 1.5 * scale);
        game.fxApi.ring(centre, 0.6, radius, color, 0.55, 1);
        game.fxApi.ring(centre, 0.4, radius * 0.6, 0xffd58a, 0.4, 0.9);
        // Debris thrown up around the impact ring reads the radius better than
        // the ring alone, which is gone in half a second.
        for (let i = 0; i < 22; i++) {
          const a = (i / 22) * Math.PI * 2 + game.rng.next() * 0.2;
          const r = radius * (0.35 + game.rng.next() * 0.6);
          const at = centre.clone().add(_v.set(Math.cos(a) * r, 0, Math.sin(a) * r));
          at.y = game.arena.groundHeightAt(at.x, at.z) + 0.2;
          game.fxApi.spawnParticle(at,
            new THREE.Vector3(Math.cos(a) * 3, 6 + game.rng.next() * 7, Math.sin(a) * 3),
            { color, size: 0.22, life: 0.7, gravity: -22 });
        }
        game.engine.addShake(0.5 + scale * 0.5);
        player.addRecoil(5);
        audio.slam(centre);
        if (fell > 6) game.ui.toast(`SLAM ×${scale.toFixed(1)}`, '#ff8a3d');
      },

      chain(fromEnemy, jumps, damage, range, color, falloff) {
        self.chainFrom(fromEnemy, jumps, damage, range, color, falloff);
      },

      addBuff(id, dur, power, maxStacks, label, extra) {
        game.player.addBuff(id, dur, power, maxStacks, label, extra);
      },
      toast(text, color) { game.ui.toast(text, color); },

      /* ---------------- character abilities ---------------- */

      dash(opts) { game.player.startDash(opts); },

      /**
       * Cargo hook. Anchors to an enemy if one is in the way, otherwise to
       * terrain, then reels the player in. Anchors almost always exist because
       * the world raycast includes the ground plane and the arena wall — a shot
       * into open sky still finds something to bite.
       */
      fireGrapple(spec) {
        const player = game.player;
        const origin = player.muzzlePosition.clone();
        const dir = player.aimDirection(new THREE.Vector3());
        const range = spec.range ?? 45;

        const eh = game.enemies.raycast(origin, dir, range);
        const wh = raycastWorld(origin, dir, range, game.arena);

        let anchor = null;
        let enemy = null;
        if (eh && (!wh || eh.distance <= wh.distance)) {
          enemy = eh.enemy;
          anchor = origin.clone().addScaledVector(dir, eh.distance);
          self.damageEnemy(enemy, spec.damage ?? 0, {
            proc: 1, source: 'Grapple Gun', hitPoint: anchor.clone(),
          });
        } else if (wh) {
          anchor = origin.clone().addScaledVector(dir, Math.max(1.5, wh.distance - 0.6));
        }

        if (!anchor) {
          // Nothing to bite: refund the charge rather than eating it.
          self.utilityCharges = Math.min(self.maxUtilityCharges, self.utilityCharges + 1);
          game.fxApi.beam(origin, origin.clone().addScaledVector(dir, range), spec.color ?? 0xffd24b, 0.14, 0.03);
          return;
        }

        game.fxApi.beam(origin, anchor, spec.color ?? 0xffd24b, 0.2, 0.06);
        game.fxApi.glow(anchor, { color: spec.color ?? 0xffd24b, size: 1.2, life: 0.25, grow: 1.4 });
        player.startGrapple(anchor, { pullSpeed: spec.pullSpeed ?? 40, enemy });
      },

      /**
       * A punch whose damage is bought with momentum — the payoff for grappling
       * in fast rather than walking up.
       */
      momentumPunch(spec) {
        const player = game.player;
        player.endGrapple();
        const speed = Math.hypot(player.velocity.x, player.velocity.z);
        const t = clamp01(speed / (spec.reference ?? 30));
        const damage = spec.baseDamage + (spec.maxDamage - spec.baseDamage) * t;

        const dir = player.aimDirection(_v2.set(0, 0, 0));
        const centre = player.chestPosition.clone().addScaledVector(dir, spec.radius * 0.5);

        self.areaDamage(centre, spec.radius, damage, {
          proc: 1, source: 'Overcharged Fist', force: spec.knockback ?? 26,
        });

        const intensity = 0.9 + t * 1.5;
        game.fxApi.explosion(centre, spec.radius, spec.color ?? 0xffd24b, intensity);
        game.fxApi.ring(centre, 1, spec.radius * 1.5, spec.color ?? 0xffd24b, 0.5, 0.9);
        game.engine.addShake(0.35 + t * 0.7);
        player.addRecoil(4 + t * 4);

        /* The punch is also the movement.
         *
         * It used to be a shove — an impulse applied after the blast, which the
         * ground friction ate in half a second. As a dash it becomes a way to
         * cross a room, and because the dash sweeps, everything between you and
         * where you land gets hit on the way through. The distance scales with
         * the same momentum the damage does, so a grapple into a punch throws
         * you the length of the arena and a standing punch barely steps. */
        const lunge = dir.clone().setY(0);
        if (lunge.lengthSq() < 1e-6) lunge.set(Math.sin(player.yaw), 0, Math.cos(player.yaw));
        player.startDash({
          dir: lunge.normalize(),
          speed: (spec.dashSpeed ?? 30) * (1 + t * 0.9),
          duration: (spec.dashTime ?? 0.22) * (1 + t * 0.55),
          iframes: 0.3,
          sweep: {
            damage: damage * (spec.sweepFraction ?? 0.45),
            radius: spec.radius * 0.42,
            proc: 0.6,
            source: 'Overcharged Fist',
            knockback: (spec.knockback ?? 26) * 0.7,
            color: spec.color ?? 0xffd24b,
          },
        });
        player.velocity.y = Math.max(player.velocity.y, 2.5 + t * 3);
        if (t > 0.7) game.ui.toast(`OVERCHARGED ×${(1 + t * 3).toFixed(1)}`, '#ffd24b');
      },

      /** Instant teleport that leaves a detonating afterimage behind. */
      blink(spec) {
        const player = game.player;
        const dir = player.aimDirection(_v.set(0, 0, 0)).clone().setY(0).normalize();
        const start = player.position.clone();
        const hit = raycastWorld(player.chestPosition, dir, spec.distance, game.arena);
        const dist = hit ? Math.max(1.5, hit.distance - 1) : spec.distance;
        const end = start.clone().addScaledVector(dir, dist);
        end.y = game.arena.groundHeightAt(end.x, end.z, start.y + 2);

        self.areaDamage(start.clone().setY(start.y + 1), spec.radius, spec.damage, {
          proc: 1, source: 'Blink',
        });
        game.fxApi.explosion(start.clone().setY(start.y + 1), spec.radius, spec.color, 0.9);
        game.fxApi.beam(start.clone().setY(start.y + 1), end.clone().setY(end.y + 1), spec.color, 0.28, 0.22);

        player.position.copy(end);
        player.velocity.multiplyScalar(0.5);
        player.dashIFrames = Math.max(player.dashIFrames || 0, 0.22);
        player.snapCamera();
        game.fxApi.glow(end.clone().setY(end.y + 1), { color: spec.color, size: 2, life: 0.3, grow: 2 });
      },

      /** Scatter of seekers that pick their own targets. */
      homingVolley(spec) {
        const player = game.player;
        const base = player.aimDirection(new THREE.Vector3());
        for (let i = 0; i < spec.count; i++) {
          const v = base.clone();
          v.x += (game.rng.next() - 0.5) * spec.spread;
          v.y += (game.rng.next() - 0.5) * spec.spread * 0.6 + 0.25;
          v.z += (game.rng.next() - 0.5) * spec.spread;
          v.normalize().multiplyScalar(24);
          game.projectiles.spawn({
            position: player.chestPosition.clone(), velocity: v,
            damage: spec.damage, proc: 0.6, radius: 0.2, life: 4, color: spec.color,
            gravity: 0, homingRadius: 40, homingStrength: 5, trail: 1, glow: 1.8,
            source: 'Umbral Volley',
          });
        }
      },

      shieldCharge(spec) {
        game.player.startShieldCharge(spec);
        game.player.grantBarrier(game.player.stats.maxHealth * (spec.barrier ?? 0.15));
      },

      bastion(spec) {
        const player = game.player;
        player.addBuff('bastion', spec.duration, spec.reduction, 1, '⬢ Bastion',
          { radius: spec.radius, color: spec.color });
        player.grantBarrier(player.stats.maxHealth * spec.barrier);
        game.fxApi.ring(player.position, 1, spec.radius, spec.color, 0.8, 1);
        game.ui.toast('BASTION', '#6fd0ff');
      },
    };
  }
}

function falloffScale(distance, f) {
  if (distance <= f.start) return 1;
  if (distance >= f.end) return f.min;
  const t = (distance - f.start) / (f.end - f.start);
  return 1 + (f.min - 1) * t;
}

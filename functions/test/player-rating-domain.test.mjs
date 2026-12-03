import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateOverallRating,
  initialPlayerAttributes,
  parsePlayerAttributes,
  resolveManOfTheMatch,
} from '../dist/players/ratingDomain.js';

test('new player attributes start at 60 and produce a 60 overall rating', () => {
  const attributes = initialPlayerAttributes();
  assert.equal(calculateOverallRating('ST', attributes), 60);
});

test('overall rating uses position weights so weak skills limit the result', () => {
  const attributes = {
    pac: 99,
    dri: 99,
    sho: 60,
    def: 60,
    pas: 60,
    phy: 60,
  };
  assert.equal(calculateOverallRating('ST', attributes), 76);
});

test('unknown positions use an unweighted average', () => {
  const attributes = { pac: 99, dri: 60, sho: 60, def: 60, pas: 60, phy: 60 };
  assert.equal(calculateOverallRating('unknown', attributes), 67);
});

test('Arabic position names use their position-specific weights', () => {
  const attributes = { pac: 99, dri: 99, sho: 60, def: 60, pas: 60, phy: 60 };
  assert.equal(calculateOverallRating('مهاجم', attributes), 76);
});

test('a midfielder with all 99 attributes has a 99 overall rating', () => {
  const attributes = { pac: 99, dri: 99, sho: 99, def: 99, pas: 99, phy: 99 };
  assert.equal(calculateOverallRating('لاعب وسط', attributes), 99);
});

test('attribute input rejects incomplete and out-of-range values', () => {
  assert.equal(parsePlayerAttributes({ pac: 60 }), null);
  assert.equal(parsePlayerAttributes({
    pac: 100, dri: 60, sho: 60, def: 60, pas: 60, phy: 60,
  }), null);
  assert.equal(parsePlayerAttributes({
    pac: 60, dri: 60, sho: 60, def: 60, pas: 60, phy: 60, rating: 99,
  }), null);
  assert.deepEqual(parsePlayerAttributes({
    pac: 60, dri: 61, sho: 62, def: 63, pas: 64, phy: 65,
  }), { pac: 60, dri: 61, sho: 62, def: 63, pas: 64, phy: 65 });
});

test('Man of the Match status persists through training and follows the latest match award', () => {
  assert.equal(resolveManOfTheMatch('training', true, false), true);
  assert.equal(resolveManOfTheMatch('match', false, true), true);
  assert.equal(resolveManOfTheMatch('match', true, false), false);
});

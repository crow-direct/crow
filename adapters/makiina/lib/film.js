function drawMotor(degrees) {
  const c = $('motor').getContext('2d');
  c.setTransform(2, 0, 0, 2, 480, 448);
  c.clearRect(-240, -224, 480, 448);
  const turn = 2 * Math.PI;
  const paint = (light, dark, r) => {
    const grad = c.createLinearGradient(-r, -r, r, r);
    for (const [stop, name] of [
      [0, dark],
      [0.2, light],
      [0.42, dark],
      [0.73, light],
      [1, dark],
    ])
      grad.addColorStop(stop, color(name));
    return grad;
  };
  function disc(r, fill, x = 0, y = 0) {
    c.fillStyle = fill;
    c.beginPath();
    c.arc(x, y, r, 0, turn);
    c.fill();
  }
  function ring(radius, width, fill, start = 0, end = turn, reverse = false) {
    c.beginPath();
    c.arc(0, 0, radius, start, end, reverse);
    c.lineWidth = width;
    c.strokeStyle = fill;
    c.stroke();
  }
  function repeat(n, f) {
    c.save();
    for (let i = 0; i < n; i++) {
      f(i);
      c.rotate(turn / n);
    }
    c.restore();
  }
  const theta = (-degrees * Math.PI) / 180;
  const zero = -Math.PI / 2;
  repeat(120, (i) => {
    c.fillStyle = color(i % 10 ? 'edge' : 'ink');
    c.fillRect(-1, -217, 2, i % 10 ? 5 : 12);
  });
  ring(202, 3, color('groove'));
  ring(202, 5, color('afterglow'), zero, zero + theta, theta < 0);
  c.shadowBlur = 30;
  c.shadowOffsetY = 14;
  c.shadowColor = color('scrim');
  disc(188, color('hood'));
  c.shadowBlur = 0;
  c.shadowOffsetY = 0;
  disc(186, paint('haze', 'hood', 186));
  disc(182, color('night'));
  disc(177, paint('indigo', 'hood', 178));
  ring(149, 2, color('slate'));
  repeat(12, () => {
    disc(9, color('hood'), 0, -163);
    disc(7, paint('groove', 'slate', 10), 0, -163);
    disc(4, color('night'), 0, -163);
  });
  disc(146, color('hood'));
  repeat(24, () => {
    ring(130, 24, color('slate'), -0.109, 0.109);
    for (let j = 0; j < 7; j++) {
      ring(120 + j * 3, 2, color('first-light'), -0.084, 0.084);
      ring(121 + j * 3, 1, color('afterglow'), -0.084, 0.084);
    }
    ring(114, 4, color('edge'), -0.118, 0.118);
  });
  c.save();
  c.rotate(theta);
  disc(108, paint('groove', 'slate', 108));
  disc(103, color('night'));
  disc(100, paint('indigo', 'ink', 100));
  repeat(8, () => {
    ring(78, 20, color('hood'), -0.17, 0.17);
    ring(87, 2, color('slate'), -0.17, 0.17);
  });
  disc(58, paint('groove', 'slate', 56));
  disc(53, color('night'));
  repeat(18, () => disc(5, paint('frost', 'slate', 7), 0, -44));
  disc(36, paint('frost', 'haze', 36));
  disc(27, color('hood'));
  c.fillStyle = color('hood');
  c.fillRect(-6, -32, 12, 10);
  c.fillStyle = color('afterglow');
  c.beginPath();
  c.moveTo(0, -110);
  c.lineTo(13, -86);
  c.lineTo(-13, -86);
  c.fill();
  c.fillRect(-4, -88, 8, 28);
  c.restore();
  disc(6, color('afterglow'), Math.sin(theta) * 202, -Math.cos(theta) * 202);
}

function milestones(r) {
  const { t_ms: t, q1_mdeg: q } = r.telemetry;
  const hits = [];
  for (const [ms, angle] of r.waypoints) {
    const row = t.findIndex(
      (v, i) => v > (hits.at(-1) ?? -1) && Math.abs(v - ms) <= 300 && Math.abs(q[i] - angle) <= 300,
    );
    if (row < 0) break;
    hits.push(t[row]);
  }
  return hits;
}

const intro = 4500,
  ending = 5200;
const scenes = runs.map((r) => ({ r, hits: milestones(r), length: intro + r.telemetry.t_ms.at(-1) + ending }));
const duration = scenes.reduce((n, s) => n + s.length, 0);
const position = $('position');
position.max = duration;
function showFrame(ms) {
  position.value = ms;
  $('scene').style.transform = 'scale(' + $('screen').clientWidth / 1280 + ')';
  $('progress').style.width = (ms / duration) * 100 + '%';
  const second = ms >= scenes[0].length;
  const { r, hits } = scenes[Number(second)];
  const { t_ms: t, q1_mdeg: q } = r.telemetry;
  const elapsed = ms - (second ? scenes[0].length : 0) - intro;
  const now = Math.max(0, Math.min(elapsed, t.at(-1)));
  const i = t.findLastIndex((stamp) => stamp <= now);
  const count = elapsed < 0 ? 0 : hits.filter((hit) => hit <= now).length;
  const angle = q[i] / 1000;
  const ok = r.openedByBuyer;
  const ended = elapsed >= t.at(-1);
  const price = money(r.price.amount),
    hold = money(r.hold.amount);
  const label = second ? '02   /   Stationary' : '01   /   Full cycle';
  let headline, subtitle, stage;
  if (elapsed < 0) {
    stage = 'Hold funded';
    headline = second ? 'Same terms. New run.' : 'A buyer orders one cycle.';
    subtitle = second
      ? 'The buyer funds another ' + hold + ' hold. The seller must deliver a signed trace of the same motion.'
      : 'The seller earns ' +
        price +
        ' for a signed recording. Crow holds ' +
        hold +
        ' including the fee for checking it.';
  } else if (!ended) {
    stage = 'Recording';
    headline = second ? 'The shaft stays still.' : 'The actuator moves.';
    subtitle = second
      ? 'The recorder still signs the samples. The flat trace misses the second checkpoint and every turn that follows.'
      : 'The blue line shows the measured output. To pass, it must cross all nine orange windows in order.';
  } else if (ok) {
    stage = 'Payment released';
    headline = 'The seller earns ' + money(r.sellerReceived) + '.';
    subtitle = 'All six checks pass. The buyer opens the encrypted delivery and verifies the signed recording.';
  } else {
    stage = 'Hold reclaimed';
    headline = 'Buyer recovers ' + money(r.buyerReturned) + '.';
    const failed = r.checks.deterministic.filter((c) => !c.passed).map((c) => c.checkId);
    subtitle =
      failed.join(',') === 'route'
        ? 'The recording fails the motion check. The seller withholds it. After the simulated deadline, the buyer reclaims the hold.'
        : 'The seller withholds the recording. The buyer reclaims the hold after the simulated deadline. Failed checks include ' +
          labels[failed[0]].toLowerCase() +
          '.';
  }
  $('bench').textContent = 'MAKIINA M   /   ' + source[r.mode];
  $('phase').textContent = label + '   ·   ' + stage;
  $('headline').textContent = headline;
  $('headline').className = ended ? (ok ? 'good' : 'bad') : '';
  $('subtitle').textContent = subtitle;
  $('rotor').textContent = (angle * 38).toFixed(2) + '°';
  $('angle').textContent = 'Output  ' + angle.toFixed(3) + '°';
  $('reached').textContent = count + ' / ' + r.waypoints.length + ' checkpoints';
  $('event').textContent = ended
    ? 'Operator keeps ' + money(r.operatorFee.amount) + '   /   ' + r.outcome
    : 'Motor schematic   /   ' + (now / 1000).toFixed(2) + ' s';
  drawMotor(angle * 38);
  plot($('moviePlot'), r, i, true);
}

const movie = $('movie');
let animation;
function pause() {
  cancelAnimationFrame(animation);
  animation = null;
  $('pause').textContent = +position.value >= duration ? 'Replay' : 'Play';
}
function play() {
  if (+position.value >= duration) position.value = 0;
  const start = performance.now() - Number(position.value);
  $('pause').textContent = 'Pause';
  function advance() {
    const elapsed = performance.now() - start;
    showFrame(Math.min(duration, elapsed));
    if (elapsed >= duration) pause();
    else animation = requestAnimationFrame(advance);
  }
  advance();
}
$('watch').hidden = runs.length !== 2;
$('watch').onclick = () => {
  stop();
  movie.showModal();
  position.value = 0;
  play();
};
$('pause').onclick = () => (animation ? pause() : play());
position.oninput = () => {
  pause();
  showFrame(Number(position.value));
};
$('closeFilm').onclick = () => movie.close();
movie.onclose = pause;
new ResizeObserver(() => {
  if (movie.open) showFrame(Number(position.value));
}).observe($('screen'));

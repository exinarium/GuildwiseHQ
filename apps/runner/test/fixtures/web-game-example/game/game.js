// Star Pond: tap the star that shines on the pond. Every ten stars the sky celebrates.
(function () {
  var sky = document.getElementById('sky');
  var scoreOut = document.getElementById('score');
  var bestOut = document.getElementById('best');
  var score = 0;
  var best = Number(localStorage.getItem('starpond.best') || 0);
  bestOut.textContent = String(best);

  var audio = new (window.AudioContext || window.webkitAudioContext)();
  var pop = null;
  fetch('sounds/pop.wav')
    .then(function (r) {
      return r.arrayBuffer();
    })
    .then(function (b) {
      return audio.decodeAudioData(b);
    })
    .then(function (buf) {
      pop = buf;
    })
    .catch(function () {
      pop = null;
    });

  function playPop() {
    if (!pop) return;
    var src = audio.createBufferSource();
    src.buffer = pop;
    src.connect(audio.destination);
    src.start();
  }

  function newStar() {
    sky.textContent = '';
    var star = document.createElement('button');
    star.className = 'star';
    star.type = 'button';
    star.setAttribute('aria-label', 'star');
    var w = Math.max(sky.clientWidth - 72, 0);
    var h = Math.max(sky.clientHeight - 72, 0);
    star.style.left = Math.floor(Math.random() * w) + 'px';
    star.style.top = Math.floor(Math.random() * h) + 'px';
    star.addEventListener('click', catchStar);
    sky.appendChild(star);
  }

  function catchStar() {
    score += 1;
    scoreOut.textContent = String(score);
    if (score > best) {
      best = score;
      localStorage.setItem('starpond.best', String(best));
      bestOut.textContent = String(best);
    }
    playPop();
    if (score % 10 === 0 && typeof window.confetti === 'function') window.confetti({ particleCount: 80, spread: 70 });
    newStar();
  }

  window.addEventListener('resize', newStar);
  newStar();
})();

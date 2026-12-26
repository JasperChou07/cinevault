(function () {
  var style = getComputedStyle(document.documentElement);
  var accent = style.getPropertyValue('--accent').trim();
  var accent2 = style.getPropertyValue('--accent2').trim();
  var ink = style.getPropertyValue('--ink').trim();
  var muted = style.getPropertyValue('--muted').trim();
  var rule = style.getPropertyValue('--rule').trim();
  var bg2 = style.getPropertyValue('--bg2').trim();

  // --- Chart: douban-score ---
  var el = document.getElementById('chart-douban');
  if (!el) return;

  var chart = echarts.init(el, null, { renderer: 'svg' });

  var data = [
    { name: '功夫女足', value: 6.2 },
    { name: '神探之痕迹', value: 6.7 },
    { name: '飞驰人生3', value: 7.4 },
    { name: '镖人：风起大漠', value: 7.5 },
    { name: '夜王', value: 7.8 },
    { name: '去你的岛', value: 7.9 },
    { name: '火遮眼', value: 8.0 },
    { name: '三国第一部：争洛阳', value: 8.1 },
    { name: '爷爷奶奶那些事', value: 8.2 },
    { name: '八仙！', value: 8.2 },
    { name: '可能的爱情', value: 8.6 },
    { name: '挽救计划', value: 8.6 },
    { name: '奥德赛', value: 8.6 },
    { name: '欢迎来龙餐馆', value: 8.7 },
    { name: '给阿嬷的情书', value: 9.2 }
  ];

  chart.setOption({
    animation: false,
    backgroundColor: 'transparent',
    grid: { left: 8, right: 56, top: 12, bottom: 8, containLabel: true },
    tooltip: {
      appendToBody: true,
      backgroundColor: bg2,
      borderColor: rule,
      textStyle: { color: ink, fontSize: 12 },
      formatter: function (p) { return p.name + '<br/>豆瓣评分 ' + p.value.toFixed(1); }
    },
    xAxis: {
      type: 'value',
      min: 5.5,
      max: 10,
      axisLine: { show: false },
      axisTick: { show: false },
      splitLine: { lineStyle: { color: rule, type: 'dashed' } },
      axisLabel: { color: muted, fontSize: 11, formatter: '{value}' }
    },
    yAxis: {
      type: 'category',
      data: data.map(function (d) { return d.name; }),
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: ink, fontSize: 12 }
    },
    series: [{
      type: 'bar',
      data: data.map(function (d) {
        var c = d.value >= 8.5 ? accent : (d.value >= 8.0 ? accent2 : muted);
        return { value: d.value, itemStyle: { color: c, borderRadius: [0, 3, 3, 0] } };
      }),
      barWidth: '58%',
      label: {
        show: true,
        position: 'right',
        color: ink,
        fontSize: 11,
        formatter: function (p) { return p.value.toFixed(1); }
      }
    }]
  });

  window.addEventListener('resize', function () { chart.resize(); });
})();

insert into teams (sport,name,short,color,key) values
('cricket','Mumbai','MI','#175ba5','mumbai'),
('cricket','Chennai','CSK','#d7b52b','chennai'),
('cricket','Bengaluru','RCB','#b51d35','bengaluru'),
('cricket','Kolkata','KKR','#673a9b','kolkata'),
('cricket','Punjab','PBKS','#bd2941','punjab'),
('cricket','Rajasthan','RR','#b02c69','rajasthan'),
('cricket','Hyderabad','SRH','#c46c25','hyderabad'),
('cricket','Gujarat','GT','#376b91','gujarat'),
('cricket','Lucknow','LSG','#743a85','lucknow'),
('cricket','Delhi','DC','#2a4b9e','delhi'),
('kabaddi','Patna Pirates','PP','#d14b29','pkl-patna'),
('kabaddi','Jaipur Pink Panthers','JPP','#b72c70','pkl-jaipur'),
('kabaddi','Puneri Paltan','PP','#2f8c64','pkl-puneri'),
('kabaddi','U Mumba','UM','#2468aa','pkl-u-mumba'),
('kabaddi','Bengaluru Bulls','BB','#b52b36','pkl-bengaluru'),
('kabaddi','Telugu Titans','TT','#df792a','pkl-telugu'),
('kabaddi','Haryana Steelers','HS','#4d6c9b','pkl-haryana'),
('kabaddi','Gujarat Giants','GG','#3d8b6a','pkl-gujarat'),
('kabaddi','Bengal Warriors','BW','#8d3c9b','pkl-bengal'),
('kabaddi','Tamil Thalaivas','TT','#d4a326','pkl-tamil'),
('kabaddi','UP Yoddhas','UP','#5271a5','pkl-up'),
('kabaddi','Dabang Delhi','DD','#c53a3a','pkl-delhi'),
('football','Northstar FC','NS','#2875a8','fc-northstar'),
('football','Royal Borough FC','RB','#b18a35','fc-royal'),
('football','Atlas United','AU','#39866c','fc-atlas'),
('football','Phoenix Athletic','PA','#b64b38','fc-phoenix'),
('football','Cosmos City','CC','#6551a2','fc-cosmos'),
('football','Titan Sporting','TS','#4a7595','fc-titans'),
('football','Metro Rangers','MR','#b05b2f','fc-rangers'),
('football','Coastal Eagles','CE','#247b88','fc-eagles')
on conflict (key) do nothing;

insert into leagues (name,sport,category,mark,c1,c2,description,is_demo,is_listed) values
('IPL 2027','cricket','Domestic','IPL','#1d4c9c','#0b2440','Indian Premier League player auction',false,true),
('WPL 2027','cricket','Women''s','WPL','#7a2f6e','#2a0f2a','Hidden demo league. It holds men''s IPL teams and men''s player data, not a women''s competition.',true,false),
('PKL Season 12','kabaddi','Domestic','PKL','#2f6b4f','#10261c','Pro Kabaddi League player auction',false,true),
('Premier League 2027','football','International','PL','#3b2a6e','#140f2b','Demo football auction with fictional clubs. Not the real Premier League.',true,true),
('La Liga Draft 2027','football','International','LL','#a1471f','#2b1207','Demo football auction with fictional clubs. Not the real La Liga.',true,true),
('Champions League Draft','football','International','UCL','#1d3a8f','#0a1638','Demo football auction with fictional clubs. Not the real UEFA Champions League.',true,true)
on conflict (name) do nothing;

insert into league_teams (league_id,team_id)
select l.id,t.id from leagues l join teams t on
  (l.name='IPL 2027' and t.sport='cricket')
  or (l.name='WPL 2027' and t.sport='cricket')
  or (l.name='PKL Season 12' and t.sport='kabaddi')
  or (l.name='Premier League 2027' and t.sport='football')
  or (l.name='La Liga Draft 2027' and t.sport='football' and t.key in ('fc-northstar','fc-royal','fc-atlas','fc-phoenix'))
  or (l.name='Champions League Draft' and t.sport='football' and t.key in ('fc-cosmos','fc-titans','fc-rangers','fc-eagles'))
on conflict do nothing;

insert into players (sport,name,role,nation,country,base_price) values
('cricket','Rohit Sharma','BAT','Indian','IND',2.00),
('cricket','Virat Kohli','BAT','Indian','IND',2.00),
('cricket','Shubman Gill','BAT','Indian','IND',1.50),
('cricket','Ruturaj Gaikwad','BAT','Indian','IND',1.20),
('cricket','Yashasvi Jaiswal','BAT','Indian','IND',1.00),
('cricket','KL Rahul','WK','Indian','IND',2.00),
('cricket','Rishabh Pant','WK','Indian','IND',2.00),
('cricket','Sanju Samson','WK','Indian','IND',1.50),
('cricket','Hardik Pandya','AR','Indian','IND',2.00),
('cricket','Ravindra Jadeja','AR','Indian','IND',1.80),
('cricket','Axar Patel','AR','Indian','IND',1.60),
('cricket','Washington Sundar','AR','Indian','IND',1.00),
('cricket','Jasprit Bumrah','BOWL','Indian','IND',2.00),
('cricket','Mohammed Siraj','BOWL','Indian','IND',1.50),
('cricket','Arshdeep Singh','BOWL','Indian','IND',1.40),
('cricket','Kuldeep Yadav','BOWL','Indian','IND',1.60),
('cricket','Yuzvendra Chahal','BOWL','Indian','IND',1.50),
('cricket','R Ashwin','BOWL','Indian','IND',0.90),
('cricket','Rashid Khan','BOWL','Overseas','AFG',2.00),
('cricket','Pat Cummins','BOWL','Overseas','AUS',2.00),
('cricket','Mitchell Starc','BOWL','Overseas','AUS',2.00),
('cricket','Trent Boult','BOWL','Overseas','NZ',1.50),
('cricket','Ben Stokes','AR','Overseas','ENG',2.00),
('cricket','Jos Buttler','WK','Overseas','ENG',2.00),
('cricket','Glenn Maxwell','AR','Overseas','AUS',1.80),
('cricket','David Warner','BAT','Overseas','AUS',1.50),
('kabaddi','Arjun Rathi','RAIDER','Indian','IND',1.20),
('kabaddi','Dev Malik','RAIDER','Indian','IND',1.00),
('kabaddi','Kabir Saran','RAIDER','Indian','IND',0.80),
('kabaddi','Manav Tyagi','RAIDER','Indian','IND',0.75),
('kabaddi','Ishaan Rathi','DEFENDER','Indian','IND',0.90),
('kabaddi','Ved Solanki','DEFENDER','Indian','IND',0.85),
('kabaddi','Omkar Desai','DEFENDER','Indian','IND',0.70),
('kabaddi','Nakul Verma','DEFENDER','Indian','IND',0.65),
('kabaddi','Reyansh Iyer','ALL-ROUNDER','Indian','IND',1.10),
('kabaddi','Tanmay Bose','ALL-ROUNDER','Indian','IND',0.95),
('kabaddi','Zorawar Singh','ALL-ROUNDER','Overseas','IRN',1.30),
('kabaddi','Farid Nazari','RAIDER','Overseas','IRN',1.40),
('football','Arlo Vance','GK','Indian','IND',0.80),
('football','Milo Trent','GK','Overseas','ENG',1.10),
('football','Kian Marsh','DEF','Indian','IND',0.90),
('football','Theo Grant','DEF','Overseas','ESP',1.30),
('football','Rafael Oduya','DEF','Overseas','BRA',1.50),
('football','Nico Serra','DEF','Overseas','ITA',1.20),
('football','Aarav Menon','MID','Indian','IND',1.00),
('football','Elias Ward','MID','Overseas','ENG',1.60),
('football','Jonas Falk','MID','Overseas','GER',1.40),
('football','Ivo Marchetti','MID','Overseas','ITA',1.30),
('football','Rohan Dutta','FWD','Indian','IND',1.10),
('football','Leo Brandt','FWD','Overseas','GER',1.80),
('football','Samir Haddad','FWD','Overseas','FRA',1.50),
('football','Diego Ferraz','FWD','Overseas','BRA',1.70),
('football','Owen Blake','FWD','Overseas','ENG',1.40)
on conflict (sport,name) do nothing;

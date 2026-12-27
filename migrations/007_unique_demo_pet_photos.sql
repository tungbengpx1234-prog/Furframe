-- Give Bruno, Tessa, and Nori distinct Wikimedia Commons photos and matching live ONNX p_wait_100 scores.
update waiting_pets set photo_url = '/samples/bruno-retriever.jpg', p_wait_100 = 0.218783 where id = 'wait-bruno' and is_demo = 1;
update waiting_pets set photo_url = '/samples/tessa-mixed.jpg', p_wait_100 = 0.879321 where id = 'wait-tessa' and is_demo = 1;
update waiting_pets set photo_url = '/samples/nori-tabby.jpg', p_wait_100 = 0.367637 where id = 'wait-nori' and is_demo = 1;
